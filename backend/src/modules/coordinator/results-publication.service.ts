import {
  AcademicOutcome,
  AssessmentSubmissionStatus,
  ProjectLifecycleStatus,
  ResultApprovalStatus,
  RoleCode,
  type ResultActionStudentDto,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import {
  ERROR_CODES,
  type DocumentedErrorCode,
} from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { RESULT_PUBLICATION_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { evaluateCompletionConditions } from "../workspace/completion-conditions.js";
import {
  loadProjectAssessmentData,
  type ProjectAssessmentData,
} from "../workspace/consolidation-engine.js";
import { normalizeDecimal4dp } from "../workspace/late-penalty-calculation.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorCommand,
  assertExaminationScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type { CoordinatorScope } from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import type {
  ApproveResultsCommand,
  ApproveResultsResult,
  PublishResultsCommand,
  PublishResultsResult,
} from "./results-publication.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Result approval + publication (F-59/F-60, FR-204–FR-212,
 * decisions 17/19/20), Slice 6 Step 7.
 *
 * Both bulk actions are all-or-nothing per call: every project is
 * scope- and state-validated before any write, inside one tenant
 * transaction under the institution lifecycle lock, so concurrent
 * approve/publish serialises to exactly one winner (the loser sees
 * the new state and 409s — one audit, one outbox set).
 * Cross-scope/missing project ids are indistinguishable 404s.
 *
 * Approval (FR-204) requires CONSOLIDATED_PENDING_APPROVAL or
 * PENDING_COORDINATOR_REAPPROVAL (re-approval after a post-approval
 * edit, BR-NEW-03) with a consolidated result for every roster
 * student and a complete assessment set; lifecycle moves to
 * RESULTS_APPROVED. Already-approved/published is a 409, never an
 * idempotent replay.
 *
 * Publication (FR-208, decision 17) is per-project: it requires
 * APPROVED_READY_FOR_PUBLICATION only for the selected projects
 * and reports programme completeness as a warning. Atomically per
 * project (FR-210): project PUBLISHED + published_by/at, lifecycle
 * RESULTS_PUBLISHED — or COMPLETED when F-62 conditions 1–4 hold
 * (decision 19, FAIL included) — consolidated rows published with
 * cond_* materialised, examiner/supervisor sheets locked
 * PUBLISHED_LOCKED (BR-21; project status flips first so the
 * safeguard trigger admits the lock transition), audit, and one
 * outbox notification per student (summary + deep link, no
 * scores/grades/outcome/feedback).
 *
 * CLOSED sessions stay writable (decision 20 narrow carve-out);
 * archived programmes block 409. Audit carries IDs/scores/status
 * only, never feedback. Zero schema changes.
 */

function projectNotFound(): AppError {
  return new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
}

function studentsWire(
  data: ProjectAssessmentData,
): ResultActionStudentDto[] {
  const registrationOrder = new Map(
    data.students.map((s, index) => [s.studentRegistrationId, index]),
  );
  return [...data.results]
    .sort(
      (a, b) =>
        (registrationOrder.get(a.student_registration_id) ?? 0) -
        (registrationOrder.get(b.student_registration_id) ?? 0),
    )
    .map((row) => ({
      student_registration_id: row.student_registration_id,
      student_user_id: row.student_user_id,
      final_rounded_score: Number(row.final_rounded_score.toString()).toFixed(
        2,
      ),
      letter_grade: row.letter_grade,
      academic_outcome: row.academic_outcome as AcademicOutcome,
    }));
}

function auditSnapshot(data: ProjectAssessmentData) {
  return {
    result_approval_status: data.resultApprovalStatus,
    lifecycle_status: data.lifecycleStatus,
    results: data.results
      .map((row) => ({
        student_registration_id: row.student_registration_id,
        student_user_id: row.student_user_id,
        consolidated_examiner_total_score: normalizeDecimal4dp(
          row.consolidated_examiner_total_score.toString(),
        ),
        individual_supervisor_score: normalizeDecimal4dp(
          row.individual_supervisor_score.toString(),
        ),
        gross_score: normalizeDecimal4dp(row.gross_score.toString()),
        effective_late_penalty: normalizeDecimal4dp(
          row.effective_late_penalty.toString(),
        ),
        net_unrounded_score: normalizeDecimal4dp(
          row.net_unrounded_score.toString(),
        ),
        final_rounded_score: Number(
          row.final_rounded_score.toString(),
        ).toFixed(2),
        letter_grade: row.letter_grade,
        academic_outcome: row.academic_outcome,
        is_published: row.is_published,
      }))
      .sort((a, b) =>
        a.student_registration_id.localeCompare(b.student_registration_id),
      ),
  };
}

export class ResultsPublicationService {
  private readonly deps: CoordinatorDependencies;

  constructor(options: { dependencies: CoordinatorDependencies }) {
    this.deps = options.dependencies;
  }

  private assertCoordinatorActor(command: {
    institutionId: string;
    appointmentId: string;
    tenantContext: {
      institutionId: string | null;
      isPlatformAdmin: boolean;
      coordinatorAppointmentId: string | null;
    };
    actor: { activeRole: RoleCode };
  }): void {
    if (command.actor.activeRole !== RoleCode.PROJECT_COORDINATOR) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Result approval and publication require an active PROJECT_COORDINATOR role bound to one appointment (BR-03).",
      );
    }
    assertCoordinatorCommand(command);
  }

  /** Validates every id is in scope before any write (404 uniform). */
  private async loadScopedProjects(
    tx: Tx,
    scope: CoordinatorScope,
    projectIds: string[],
  ): Promise<ProjectAssessmentData[]> {
    const scoped = await tx.projects.findMany({
      where: {
        id: { in: projectIds },
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: { id: true },
    });
    if (scoped.length !== projectIds.length) throw projectNotFound();
    const loaded = await loadProjectAssessmentData(tx, {
      institutionId: scope.institutionId,
      projectIds,
      includePenalties: false,
    });
    return projectIds.map((projectId) => {
      const data = loaded.get(projectId);
      if (data === undefined) throw projectNotFound();
      return data;
    });
  }

  private assertConsolidatedForEveryStudent(
    data: ProjectAssessmentData,
    code: DocumentedErrorCode,
    verb: string,
  ): void {
    const resultRegistrations = new Set(
      data.results.map((row) => row.student_registration_id),
    );
    const complete =
      data.isComplete &&
      data.students.length > 0 &&
      data.students.every((student) =>
        resultRegistrations.has(student.studentRegistrationId),
      ) &&
      data.results.every((row) => !row.is_published);
    if (!complete) {
      throw new AppError(
        code,
        `Results cannot be ${verb} until every appointed examiner and the supervisor (for every student) have submitted and consolidation is complete (FR-204).`,
      );
    }
  }

  /** `POST /coordinator/projects/approve-results` (FR-204–FR-206). */
  async approveResults(
    command: ApproveResultsCommand,
  ): Promise<ApproveResultsResult> {
    this.assertCoordinatorActor(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await loadCoordinatorScope(tx, {
          institutionId: command.institutionId,
          appointmentId: command.appointmentId,
          coordinatorUserId: command.actor.userId,
        });
        assertExaminationScopeWritable(scope);
        const projects = await this.loadScopedProjects(
          tx,
          scope,
          command.body.project_ids,
        );
        // Validate all before writing any (all-or-nothing).
        for (const data of projects) {
          if (
            data.resultApprovalStatus !==
              ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL &&
            data.resultApprovalStatus !==
              ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL
          ) {
            throw new AppError(
              ERROR_CODES.RESULT_APPROVAL_STATE_CONFLICT,
              data.resultApprovalStatus ===
                ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION
                ? "These results are already approved and ready for publication."
                : data.resultApprovalStatus === ResultApprovalStatus.PUBLISHED
                  ? "These results have already been published (BR-21)."
                  : "These results are not consolidated and ready for approval (FR-204).",
            );
          }
          this.assertConsolidatedForEveryStudent(
            data,
            ERROR_CODES.RESULT_APPROVAL_STATE_CONFLICT,
            "approved",
          );
        }

        const now = new Date();
        const items: ApproveResultsResult["items"] = [];
        for (const data of projects) {
          const previous = auditSnapshot(data);
          await tx.projects.update({
            where: { id: data.projectId },
            data: {
              result_approval_status:
                ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION,
              lifecycle_status: ProjectLifecycleStatus.RESULTS_APPROVED,
              approved_by_coordinator_id: command.actor.userId,
              approved_at: now,
              updated_at: now,
            },
          });
          await appendCoordinatorAudit(
            this.deps.auditWriter.appendAuditRecord,
            tx,
            {
              scope,
              actor: command.actor,
              actionCode: AUDIT_ACTIONS.RESULT_APPROVED,
              targetEntityType: "project",
              targetEntityId: data.projectId,
              projectId: data.projectId,
              isConfidentialAcademicPayload: true,
              previousState: previous,
              resultingState: {
                ...previous,
                result_approval_status:
                  ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION,
                lifecycle_status: ProjectLifecycleStatus.RESULTS_APPROVED,
                approved_by_coordinator_id: command.actor.userId,
                approved_at: now.toISOString(),
                reapproval:
                  data.resultApprovalStatus ===
                  ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL,
              },
            },
          );
          items.push({
            project_id: data.projectId,
            lifecycle_status: ProjectLifecycleStatus.RESULTS_APPROVED,
            result_approval_status:
              ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION,
            approved_at: now.toISOString(),
            student_count: data.students.length,
            students: studentsWire(data),
          });
        }
        return {
          programme_id: scope.programmeId,
          academic_session_id: scope.academicSessionId,
          approved_count: items.length,
          items,
        };
      },
    );
  }

  /** `POST /coordinator/projects/publish-results` (FR-208–FR-212). */
  async publishResults(
    command: PublishResultsCommand,
  ): Promise<PublishResultsResult> {
    this.assertCoordinatorActor(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await loadCoordinatorScope(tx, {
          institutionId: command.institutionId,
          appointmentId: command.appointmentId,
          coordinatorUserId: command.actor.userId,
        });
        assertExaminationScopeWritable(scope);
        const projects = await this.loadScopedProjects(
          tx,
          scope,
          command.body.project_ids,
        );
        for (const data of projects) {
          if (
            data.resultApprovalStatus !==
            ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION
          ) {
            throw new AppError(
              ERROR_CODES.RESULT_PUBLICATION_STATE_CONFLICT,
              data.resultApprovalStatus === ResultApprovalStatus.PUBLISHED
                ? "These results have already been published (BR-21)."
                : "Results must be approved before publication (FR-208).",
            );
          }
          this.assertConsolidatedForEveryStudent(
            data,
            ERROR_CODES.RESULT_PUBLICATION_STATE_CONFLICT,
            "published",
          );
        }

        const institution = await tx.institutions.findFirst({
          where: { id: scope.institutionId },
          select: { name: true },
        });
        const now = new Date();
        const items: PublishResultsResult["items"] = [];
        for (const data of projects) {
          const previous = auditSnapshot(data);
          // F-62 conditions 1–4 are project-level here (assessments
          // complete is already validated); condition 5 is per
          // student outcome. Terminal completion includes FAIL
          // (decision 19).
          const evaluation = await evaluateCompletionConditions(tx, {
            institutionId: scope.institutionId,
            programmeId: scope.programmeId,
            academicSessionId: scope.academicSessionId,
            projectId: data.projectId,
            approvedTopicTitle: data.approvedTopicTitle,
            assessmentsCompleted: true,
            resultPublished: true,
            academicOutcome: null,
          });
          const lifecycle = evaluation.isTerminallyCompleted
            ? ProjectLifecycleStatus.COMPLETED
            : ProjectLifecycleStatus.RESULTS_PUBLISHED;

          // Project status first: the BR-21 trigger then admits the
          // SUBMITTED -> PUBLISHED_LOCKED sheet transition (and
          // would reject any other post-publication sheet edit).
          await tx.projects.update({
            where: { id: data.projectId },
            data: {
              result_approval_status: ResultApprovalStatus.PUBLISHED,
              lifecycle_status: lifecycle,
              published_by_coordinator_id: command.actor.userId,
              published_at: now,
              updated_at: now,
            },
          });
          for (const row of data.results) {
            await tx.consolidated_student_results.update({
              where: { id: row.id },
              data: {
                is_published: true,
                published_at: now,
                published_by_coordinator_id: command.actor.userId,
                cond_topic_approved: evaluation.conditions.topic_approved,
                cond_interim_milestones_approved:
                  evaluation.conditions.interim_milestones_approved,
                cond_final_submission_approved:
                  evaluation.conditions.final_submission_approved,
                cond_assessments_completed: true,
                cond_result_published_and_passed:
                  row.academic_outcome === AcademicOutcome.PASS,
                updated_at: now,
              },
            });
          }
          await tx.examiner_assessments.updateMany({
            where: {
              institution_id: scope.institutionId,
              project_id: data.projectId,
              status: AssessmentSubmissionStatus.SUBMITTED,
            },
            data: {
              status: AssessmentSubmissionStatus.PUBLISHED_LOCKED,
              updated_at: now,
            },
          });
          await tx.supervisor_assessments.updateMany({
            where: {
              institution_id: scope.institutionId,
              project_id: data.projectId,
              status: AssessmentSubmissionStatus.SUBMITTED,
            },
            data: {
              status: AssessmentSubmissionStatus.PUBLISHED_LOCKED,
              updated_at: now,
            },
          });

          const studentUsers = await tx.users.findMany({
            where: {
              institution_id: scope.institutionId,
              id: { in: data.students.map((s) => s.studentUserId) },
            },
            select: { id: true, email: true, full_name: true },
          });
          const userById = new Map(studentUsers.map((u) => [u.id, u]));
          for (const student of data.students) {
            const user = userById.get(student.studentUserId);
            if (user === undefined) continue;
            await tx.transactional_outbox_events.create({
              data: {
                institution_id: scope.institutionId,
                event_type: RESULT_PUBLICATION_NOTIFICATION_EVENT,
                aggregate_type: "project",
                aggregate_id: data.projectId,
                payload_jsonb: {
                  institution_id: scope.institutionId,
                  institution_name: institution?.name ?? "Clario institution",
                  email: user.email,
                  full_name: user.full_name,
                  programme_name: scope.programmeName,
                  programme_code: scope.programmeCode,
                  academic_session_label: scope.academicSessionLabel,
                  deep_link_path: `/student/projects/${data.projectId}/result-breakdown`,
                  project_id: data.projectId,
                } satisfies Prisma.InputJsonObject,
              },
            });
          }

          await appendCoordinatorAudit(
            this.deps.auditWriter.appendAuditRecord,
            tx,
            {
              scope,
              actor: command.actor,
              actionCode: AUDIT_ACTIONS.RESULT_PUBLISHED,
              targetEntityType: "project",
              targetEntityId: data.projectId,
              projectId: data.projectId,
              isConfidentialAcademicPayload: true,
              previousState: previous,
              resultingState: {
                ...previous,
                result_approval_status: ResultApprovalStatus.PUBLISHED,
                lifecycle_status: lifecycle,
                published_by_coordinator_id: command.actor.userId,
                published_at: now.toISOString(),
                completion_conditions: {
                  topic_approved: evaluation.conditions.topic_approved,
                  interim_milestones_approved:
                    evaluation.conditions.interim_milestones_approved,
                  final_submission_approved:
                    evaluation.conditions.final_submission_approved,
                  assessments_completed: true,
                },
                results: previous.results.map((row) => ({
                  ...row,
                  is_published: true,
                  cond_result_published_and_passed:
                    row.academic_outcome === AcademicOutcome.PASS,
                })),
              },
            },
          );
          items.push({
            project_id: data.projectId,
            lifecycle_status: lifecycle,
            result_approval_status: ResultApprovalStatus.PUBLISHED,
            published_at: now.toISOString(),
            student_count: data.students.length,
            students: studentsWire(data),
          });
        }

        const [totalProjects, publishedProjects] = await Promise.all([
          tx.projects.count({
            where: {
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
            },
          }),
          tx.projects.count({
            where: {
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
              result_approval_status: ResultApprovalStatus.PUBLISHED,
            },
          }),
        ]);
        const unpublished = totalProjects - publishedProjects;
        return {
          programme_id: scope.programmeId,
          academic_session_id: scope.academicSessionId,
          published_count: items.length,
          items,
          programme_completeness: {
            total_projects: totalProjects,
            published_projects: publishedProjects,
            unpublished_projects: unpublished,
            is_complete: unpublished === 0,
            warning:
              unpublished === 0
                ? null
                : `${String(unpublished)} project(s) in this programme and session are not yet published; per-project publication proceeds without them (decision 17).`,
          },
        };
      },
    );
  }
}
