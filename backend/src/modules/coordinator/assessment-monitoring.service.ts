import {
  AcademicOutcome,
  AssessmentSubmissionStatus,
  ResultApprovalStatus,
  RoleCode,
  type AssessmentMonitoringDto,
  type AssessmentMonitoringProjectDto,
  type ConsolidatedSheetDto,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { ASSESSMENT_REMINDER_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { AssessmentStructureService } from "../workspace/assessment-structure.service.js";
import {
  consolidateProjectInTransaction,
  loadProjectAssessmentData,
  sheetCriterionScores,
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
  AssessmentMonitoringCommand,
  AssessmentMonitoringResult,
  AssessmentReminderCommand,
  AssessmentReminderResult,
  ConsolidateProjectCommand,
  ConsolidateProjectResult,
  ConsolidatedSheetCommand,
  ConsolidatedSheetResult,
} from "./assessment-monitoring.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Assessment completion monitoring + consolidation (F-57/F-58,
 * FR-199–FR-203, BR-03/BR-17/BR-20/BR-NEW-02), Slice 6 Step 6.
 *
 * `GET /coordinator/assessments/monitoring` — per-project
 * completeness for the appointment scope: examiners appointed vs
 * required, submitted vs pending (named), supervisor sheets per
 * student, overdue against the structure due date, readiness
 * status, KPI aggregates and bottleneck filters like progress
 * monitoring (FR-201). Submitted scores serialise to the
 * coordinator only; IA/PA are PEP-denied on the prefix and denied
 * again by role/scope here.
 *
 * `GET /coordinator/projects/{id}/consolidated-sheet` — the
 * FR-200/FR-203 drill-down: every examiner/supervisor sheet
 * (criterion scores, feedback, edit history), late-penalty
 * breakdown, consolidated per-student results when present, and
 * the missing-assessor list when not. Cross-scope projects are
 * indistinguishable 404s.
 *
 * `POST /coordinator/projects/{id}/consolidate` — documented REST
 * deviation (the contract's sheet is GET-only; F-58 §D specifies a
 * Trigger/Refresh Consolidation action): recomputes consolidation
 * until approval. Blocked 409 ASSESSMENT_CONSOLIDATION_INCOMPLETE
 * until required examiners (decision 6, all ACTIVE appointees
 * BR-20) and every student's supervisor sheet are submitted;
 * blocked after approval (approval locks the numbers — an
 * assessment edit recalculates into re-approval instead,
 * BR-NEW-03) and after publication (BR-21). Identical refresh is
 * a no-op. The completing submission already consolidates
 * automatically (FR-202, engine hook), so this endpoint is the
 * refresh/invalidation-recovery path.
 *
 * `POST /coordinator/projects/{id}/assessments/reminder` —
 * FR-201 reminder to an outstanding examiner/supervisor via
 * outbox summary + deep link, no scores; audited IDs/status only.
 *
 * CLOSED sessions stay writable under the examination/results
 * carve-out (decision 20); archived programmes block writes 409,
 * reads still served. Zero schema changes.
 */

const SUBMITTED: string[] = [
  AssessmentSubmissionStatus.SUBMITTED,
  AssessmentSubmissionStatus.PUBLISHED_LOCKED,
];

function projectNotFound(): AppError {
  return new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
}

function isSupervisorOverdue(
  data: ProjectAssessmentData,
  dueUtc: string | null,
  now: Date,
): boolean {
  return (
    dueUtc !== null &&
    new Date(dueUtc).getTime() < now.getTime() &&
    data.students.length > 0 &&
    data.supervisorSubmittedCount < data.students.length
  );
}

function monitoringProject(
  data: ProjectAssessmentData,
  dueUtc: string | null,
  now: Date,
): AssessmentMonitoringProjectDto {
  const resultByRegistration = new Map(
    data.results.map((row) => [row.student_registration_id, row]),
  );
  return {
    project_id: data.projectId,
    project_type:
      data.projectType as AssessmentMonitoringProjectDto["project_type"],
    group_id: data.groupId,
    group_code: data.groupCode,
    approved_topic_title: data.approvedTopicTitle,
    lifecycle_status:
      data.lifecycleStatus as AssessmentMonitoringProjectDto["lifecycle_status"],
    result_approval_status:
      data.resultApprovalStatus as AssessmentMonitoringProjectDto["result_approval_status"],
    readiness_status: data.readinessStatus,
    assigned_supervisor_user_id: data.assignedSupervisorUserId,
    assigned_supervisor_name: data.assignedSupervisorName,
    required_examiner_count: data.requiredExaminerCount,
    appointed_examiner_count: data.examiners.length,
    submitted_examiner_count: data.submittedExaminerCount,
    pending_examiner_count:
      data.examiners.length - data.submittedExaminerCount,
    examiners: data.examiners.map((examiner) => ({
      appointment_id: examiner.appointmentId,
      examiner_user_id: examiner.examinerUserId,
      examiner_full_name: examiner.examinerFullName,
      assessment_status:
        examiner.status as AssessmentMonitoringProjectDto["examiners"][number]["assessment_status"],
      document_subtotal_score: examiner.documentSubtotalScore,
      defence_subtotal_score: examiner.defenceSubtotalScore,
      examiner_total_score: examiner.examinerTotalScore,
      submitted_at: examiner.submittedAt?.toISOString() ?? null,
    })),
    student_count: data.students.length,
    supervisor_submitted_count: data.supervisorSubmittedCount,
    supervisor_pending_count:
      data.students.length - data.supervisorSubmittedCount,
    students: data.students.map((student) => {
      const result = resultByRegistration.get(student.studentRegistrationId);
      return {
        student_registration_id: student.studentRegistrationId,
        student_user_id: student.studentUserId,
        full_name: student.fullName,
        matriculation_number: student.matriculationNumber,
        is_designated_submitter: student.isDesignatedSubmitter,
        supervisor_assessment_status:
          student.supervisorStatus as AssessmentMonitoringProjectDto["students"][number]["supervisor_assessment_status"],
        supervisor_total_score: student.supervisorTotalScore,
        consolidated_result:
          result === undefined
            ? null
            : {
                final_rounded_score: Number(
                  result.final_rounded_score.toString(),
                ).toFixed(2),
                letter_grade: result.letter_grade,
                academic_outcome: result.academic_outcome as AcademicOutcome,
              },
      };
    }),
    supervisor_assessment_due_utc: dueUtc,
    is_supervisor_overdue: isSupervisorOverdue(data, dueUtc, now),
    is_complete: data.isComplete,
    consolidated_student_count: data.results.length,
  };
}

export class AssessmentMonitoringService {
  private readonly deps: CoordinatorDependencies;
  private readonly structureService: AssessmentStructureService;

  constructor(options: { dependencies: CoordinatorDependencies }) {
    this.deps = options.dependencies;
    this.structureService = new AssessmentStructureService({
      dependencies: options.dependencies,
    });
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
    // Defence in depth behind the PEP + controller gate: IA/PA and
    // every non-coordinator role are denied here too (BR-25).
    if (command.actor.activeRole !== RoleCode.PROJECT_COORDINATOR) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Assessment monitoring and consolidation require an active PROJECT_COORDINATOR role bound to one appointment (BR-03).",
      );
    }
    assertCoordinatorCommand(command);
  }

  private async loadScope(
    tx: Tx,
    command: {
      institutionId: string;
      appointmentId: string;
      actor: { userId: string };
    },
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async loadScopedProject(
    tx: Tx,
    scope: CoordinatorScope,
    projectId: string,
  ): Promise<ProjectAssessmentData> {
    const project = await tx.projects.findFirst({
      where: {
        id: projectId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: { id: true },
    });
    if (project === null) throw projectNotFound();
    const loaded = await loadProjectAssessmentData(tx, {
      institutionId: scope.institutionId,
      projectIds: [projectId],
      includePenalties: true,
    });
    const data = loaded.get(projectId);
    if (data === undefined) throw projectNotFound();
    return data;
  }

  private async sheetWire(
    tx: Tx,
    scope: CoordinatorScope,
    data: ProjectAssessmentData,
  ): Promise<ConsolidatedSheetDto> {
    const structure = await this.structureService.getFullStructure(tx, {
      institutionId: scope.institutionId,
      programmeId: scope.programmeId,
      programmeName: scope.programmeName,
      programmeCode: scope.programmeCode,
      academicSessionId: scope.academicSessionId,
      academicSessionLabel: scope.academicSessionLabel,
      academicSessionStatus: scope.academicSessionStatus,
    });
    const now = new Date();
    const studentByRegistration = new Map(
      data.students.map((s) => [s.studentRegistrationId, s]),
    );
    const results = [...data.results]
      .sort((a, b) =>
        (
          studentByRegistration.get(a.student_registration_id)
            ?.matriculationNumber ?? ""
        ).localeCompare(
          studentByRegistration.get(b.student_registration_id)
            ?.matriculationNumber ?? "",
        ),
      )
      .map((row) => {
        const student = studentByRegistration.get(
          row.student_registration_id,
        );
        return {
          consolidated_result_id: row.id,
          student_registration_id: row.student_registration_id,
          student_user_id: row.student_user_id,
          student_full_name: student?.fullName ?? "Unknown student",
          matriculation_number: student?.matriculationNumber ?? "",
          consolidated_examiner_document_score: normalizeDecimal4dp(
            row.consolidated_examiner_doc_score.toString(),
          ),
          consolidated_examiner_defence_score: normalizeDecimal4dp(
            row.consolidated_examiner_defence_score.toString(),
          ),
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
          academic_outcome: row.academic_outcome as AcademicOutcome,
          consolidation_method:
            row.consolidation_method_used as ConsolidatedSheetDto["results"][number]["consolidation_method"],
          final_rounding_mode: structure.final_rounding_mode,
          is_published: row.is_published,
          consolidated_at: row.consolidated_at.toISOString(),
          updated_at: row.updated_at.toISOString(),
        };
      });
    const firstResult = results[0];
    return {
      project_id: data.projectId,
      project_type: data.projectType as ConsolidatedSheetDto["project_type"],
      group_id: data.groupId,
      group_code: data.groupCode,
      approved_topic_title: data.approvedTopicTitle,
      lifecycle_status:
        data.lifecycleStatus as ConsolidatedSheetDto["lifecycle_status"],
      result_approval_status:
        data.resultApprovalStatus as ConsolidatedSheetDto["result_approval_status"],
      readiness_status: data.readinessStatus,
      is_complete: data.isComplete,
      required_examiner_count: data.requiredExaminerCount,
      appointed_examiner_count: data.examiners.length,
      submitted_examiner_count: data.submittedExaminerCount,
      student_count: data.students.length,
      supervisor_submitted_count: data.supervisorSubmittedCount,
      supervisor_assessment_due_utc:
        structure.supervisor_assessment_due_utc,
      is_supervisor_overdue: isSupervisorOverdue(
        data,
        structure.supervisor_assessment_due_utc,
        now,
      ),
      assessment_structure: {
        is_configured: structure.is_configured,
        is_locked: structure.is_locked,
        total_max_marks: structure.total_max_marks,
        supervisor_max_marks: structure.supervisor_max_marks,
        examiner_document_max_marks: structure.examiner_document_max_marks,
        examiner_defence_max_marks: structure.examiner_defence_max_marks,
        pass_mark_threshold: structure.pass_mark_threshold,
        examiner_consolidation_method:
          structure.examiner_consolidation_method,
        final_rounding_mode: structure.final_rounding_mode,
        grade_scale_bands: structure.grade_scale_bands,
      },
      examiner_sheets: data.examiners.map((examiner) => ({
        appointment_id: examiner.appointmentId,
        assessment_id: examiner.assessmentId,
        examiner_user_id: examiner.examinerUserId,
        examiner_full_name: examiner.examinerFullName,
        status:
          examiner.status as ConsolidatedSheetDto["examiner_sheets"][number]["status"],
        document_criterion_scores: SUBMITTED.includes(examiner.status)
          ? sheetCriterionScores(
              examiner.documentCriterionScores,
              "examiner document",
            )
          : [],
        document_subtotal_score: examiner.documentSubtotalScore,
        defence_criterion_scores: SUBMITTED.includes(examiner.status)
          ? sheetCriterionScores(
              examiner.defenceCriterionScores,
              "examiner defence",
            )
          : [],
        defence_subtotal_score: examiner.defenceSubtotalScore,
        examiner_total_score: examiner.examinerTotalScore,
        formal_examination_feedback: examiner.formalFeedback,
        revision_number: examiner.revisionNumber,
        edit_reason: examiner.editReason,
        submitted_at: examiner.submittedAt?.toISOString() ?? null,
        last_edited_at: examiner.lastEditedAt?.toISOString() ?? null,
      })),
      supervisor_sheets: data.students.map((student) => ({
        assessment_id: student.supervisorAssessmentId,
        student_registration_id: student.studentRegistrationId,
        student_user_id: student.studentUserId,
        student_full_name: student.fullName,
        matriculation_number: student.matriculationNumber,
        supervisor_user_id: student.supervisorUserId,
        supervisor_full_name: student.supervisorFullName,
        status:
          student.supervisorStatus as ConsolidatedSheetDto["supervisor_sheets"][number]["status"],
        criterion_scores: SUBMITTED.includes(student.supervisorStatus)
          ? sheetCriterionScores(
              student.supervisorCriterionScores,
              "supervisor",
            )
          : [],
        supervisor_total_score: student.supervisorTotalScore,
        qualitative_feedback: student.supervisorFeedback,
        revision_number: student.supervisorRevisionNumber,
        edit_reason: student.supervisorEditReason,
        submitted_at: student.supervisorSubmittedAt?.toISOString() ?? null,
        last_edited_at:
          student.supervisorLastEditedAt?.toISOString() ?? null,
      })),
      late_penalties: data.penalties.map((penalty) => ({
        penalty_id: penalty.penaltyId,
        submission_version_id: penalty.submissionVersionId,
        milestone_id: penalty.milestoneId,
        milestone_title: penalty.milestoneTitle,
        milestone_type: penalty.milestoneType,
        version_number: penalty.versionNumber,
        calculated_penalty_marks: penalty.calculatedPenaltyMarks,
        overridden_penalty_marks: penalty.overriddenPenaltyMarks,
        effective_penalty_marks: penalty.effectivePenaltyMarks,
        override_status: penalty.overrideStatus as
          | "ACTIVE"
          | "OVERRIDDEN"
          | "WAIVED",
        counted_in_consolidation: penalty.countedInConsolidation,
      })),
      effective_late_penalty_total: data.effectiveLatePenaltyTotal,
      consolidated_examiner_document_score:
        firstResult?.consolidated_examiner_document_score ?? null,
      consolidated_examiner_defence_score:
        firstResult?.consolidated_examiner_defence_score ?? null,
      consolidated_examiner_total_score:
        firstResult?.consolidated_examiner_total_score ?? null,
      results,
      missing: {
        examiner_user_ids: data.examiners
          .filter((e) => !SUBMITTED.includes(e.status))
          .map((e) => e.examinerUserId),
        examiners_short_of_required: Math.max(
          0,
          data.requiredExaminerCount - data.examiners.length,
        ),
        student_registration_ids: data.students
          .filter((s) => !SUBMITTED.includes(s.supervisorStatus))
          .map((s) => s.studentRegistrationId),
      },
    };
  }

  /** `GET /coordinator/assessments/monitoring` (FR-199/FR-201). */
  async monitoring(
    command: AssessmentMonitoringCommand,
  ): Promise<AssessmentMonitoringResult> {
    this.assertCoordinatorActor(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const [projects, structure] = await Promise.all([
          tx.projects.findMany({
            where: {
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
            },
            select: { id: true },
          }),
          this.structureService.getFullStructure(tx, {
            institutionId: scope.institutionId,
            programmeId: scope.programmeId,
            programmeName: scope.programmeName,
            programmeCode: scope.programmeCode,
            academicSessionId: scope.academicSessionId,
            academicSessionLabel: scope.academicSessionLabel,
            academicSessionStatus: scope.academicSessionStatus,
          }),
        ]);
        const loaded = await loadProjectAssessmentData(tx, {
          institutionId: scope.institutionId,
          projectIds: projects.map((p) => p.id),
          includePenalties: false,
        });
        const now = new Date();
        const dueUtc = structure.supervisor_assessment_due_utc;
        const all = [...loaded.values()].map((data) =>
          monitoringProject(data, dueUtc, now),
        );

        const query = command.query;
        const search = query.search?.toLowerCase();
        const filtered = all
          .filter((item) => {
            if (
              query.readiness_status !== undefined &&
              item.readiness_status !== query.readiness_status
            ) {
              return false;
            }
            if (query.incomplete_examiner !== undefined) {
              const incomplete =
                item.appointed_examiner_count <
                  item.required_examiner_count ||
                item.pending_examiner_count > 0;
              if (incomplete !== query.incomplete_examiner) return false;
            }
            if (query.incomplete_supervisor !== undefined) {
              const incomplete = item.supervisor_pending_count > 0;
              if (incomplete !== query.incomplete_supervisor) return false;
            }
            if (
              query.overdue !== undefined &&
              item.is_supervisor_overdue !== query.overdue
            ) {
              return false;
            }
            if (
              query.project_type !== undefined &&
              item.project_type !== query.project_type
            ) {
              return false;
            }
            if (
              query.lifecycle_status !== undefined &&
              item.lifecycle_status !== query.lifecycle_status
            ) {
              return false;
            }
            if (
              query.supervisor_user_id !== undefined &&
              item.assigned_supervisor_user_id !== query.supervisor_user_id
            ) {
              return false;
            }
            if (
              query.pending_examiner_user_id !== undefined &&
              !item.examiners.some(
                (e) =>
                  e.examiner_user_id === query.pending_examiner_user_id &&
                  !SUBMITTED.includes(e.assessment_status),
              )
            ) {
              return false;
            }
            if (search !== undefined) {
              const haystack = [
                item.group_code ?? "",
                item.approved_topic_title ?? "",
                item.assigned_supervisor_name ?? "",
                ...item.students.flatMap((s) => [
                  s.full_name,
                  s.matriculation_number,
                ]),
                ...item.examiners.map((e) => e.examiner_full_name),
              ]
                .join(" ")
                .toLowerCase();
              if (!haystack.includes(search)) return false;
            }
            return true;
          })
          .sort((a, b) => {
            const keyA =
              a.group_code ??
              a.students[0]?.matriculation_number ??
              a.project_id;
            const keyB =
              b.group_code ??
              b.students[0]?.matriculation_number ??
              b.project_id;
            const diff = keyA.localeCompare(keyB);
            return diff !== 0 ? diff : a.project_id.localeCompare(b.project_id);
          });

        let startIndex = 0;
        if (query.cursor !== undefined) {
          const cursorIndex = filtered.findIndex(
            (item) => item.project_id === query.cursor,
          );
          if (cursorIndex === -1) {
            throw new AppError(
              ERROR_CODES.VALIDATION_ERROR,
              "cursor does not reference a project in this list.",
              [
                {
                  field: "cursor",
                  message: "cursor does not reference a project in this list.",
                },
              ],
            );
          }
          startIndex = cursorIndex + 1;
        }
        const page = filtered.slice(startIndex, startIndex + query.limit);
        const hasMore = startIndex + page.length < filtered.length;

        const countReadiness = (status: string): number =>
          all.filter((item) => item.readiness_status === status).length;
        const result: AssessmentMonitoringDto = {
          programme_id: scope.programmeId,
          programme_name: scope.programmeName,
          programme_code: scope.programmeCode,
          academic_session_id: scope.academicSessionId,
          academic_session_label: scope.academicSessionLabel,
          academic_session_status: scope.academicSessionStatus,
          supervisor_assessment_due_utc: dueUtc,
          aggregates: {
            total_projects: all.length,
            awaiting_assessments: countReadiness("AWAITING_ASSESSMENTS"),
            ready_for_consolidation: countReadiness(
              "READY_FOR_CONSOLIDATION",
            ),
            consolidated_pending_approval: countReadiness(
              "CONSOLIDATED_PENDING_APPROVAL",
            ),
            pending_coordinator_reapproval: countReadiness(
              "PENDING_COORDINATOR_REAPPROVAL",
            ),
            approved_unpublished: countReadiness(
              "APPROVED_READY_FOR_PUBLICATION",
            ),
            published: countReadiness("PUBLISHED"),
            incomplete_examiner_projects: all.filter(
              (item) =>
                item.appointed_examiner_count <
                  item.required_examiner_count ||
                item.pending_examiner_count > 0,
            ).length,
            incomplete_supervisor_projects: all.filter(
              (item) => item.supervisor_pending_count > 0,
            ).length,
            overdue_supervisor_projects: all.filter(
              (item) => item.is_supervisor_overdue,
            ).length,
            no_examiners_appointed_projects: all.filter(
              (item) => item.appointed_examiner_count === 0,
            ).length,
          },
          items: page,
          next_cursor: hasMore
            ? (page.at(-1)?.project_id ?? null)
            : null,
          has_more: hasMore,
          limit: query.limit,
          filtered_total: filtered.length,
        };
        return result;
      },
    );
  }

  /** `GET /coordinator/projects/{id}/consolidated-sheet` (FR-203). */
  async consolidatedSheet(
    command: ConsolidatedSheetCommand,
  ): Promise<ConsolidatedSheetResult> {
    this.assertCoordinatorActor(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const data = await this.loadScopedProject(
          tx,
          scope,
          command.projectId,
        );
        return this.sheetWire(tx, scope, data);
      },
    );
  }

  /** `POST /coordinator/projects/{id}/consolidate` (FR-202 refresh). */
  async consolidate(
    command: ConsolidateProjectCommand,
  ): Promise<ConsolidateProjectResult> {
    this.assertCoordinatorActor(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);
        const data = await this.loadScopedProject(
          tx,
          scope,
          command.projectId,
        );
        if (
          data.resultApprovalStatus ===
          ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION
        ) {
          throw new AppError(
            ERROR_CODES.ASSESSMENT_STATE_CONFLICT,
            "Results are approved; consolidation is locked until an assessment edit triggers re-approval (BR-NEW-03).",
          );
        }
        const outcome = await consolidateProjectInTransaction(
          tx,
          {
            actor: command.actor,
            auditAppend: this.deps.auditWriter.appendAuditRecord,
            structureService: this.structureService,
          },
          {
            institutionId: scope.institutionId,
            projectId: command.projectId,
            notifyCoordinators: false,
          },
        );
        if (!outcome.consolidated) {
          throw new AppError(
            ERROR_CODES.ASSESSMENT_CONSOLIDATION_INCOMPLETE,
            "Consolidation is blocked until the required examiners have submitted and the supervisor has assessed every student (FR-202, decision 6).",
          );
        }
        return this.sheetWire(tx, scope, outcome.data);
      },
    );
  }

  /** `POST /coordinator/projects/{id}/assessments/reminder` (FR-201). */
  async sendReminder(
    command: AssessmentReminderCommand,
  ): Promise<AssessmentReminderResult> {
    this.assertCoordinatorActor(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);
        const data = await this.loadScopedProject(
          tx,
          scope,
          command.projectId,
        );
        if (
          data.resultApprovalStatus === ResultApprovalStatus.PUBLISHED ||
          data.publishedAt !== null
        ) {
          throw new AppError(
            ERROR_CODES.ASSESSMENT_STATE_CONFLICT,
            "Results are published; assessment reminders no longer apply.",
          );
        }
        const { recipient_type, recipient_user_id } = command.body;
        let outstandingCount = 0;
        if (recipient_type === "EXAMINER") {
          const examiner = data.examiners.find(
            (e) => e.examinerUserId === recipient_user_id,
          );
          if (examiner === undefined || SUBMITTED.includes(examiner.status)) {
            throw new AppError(
              ERROR_CODES.ASSESSMENT_STATE_CONFLICT,
              "This examiner has no outstanding assessment on this project.",
            );
          }
          outstandingCount = 1;
        } else {
          if (data.assignedSupervisorUserId !== recipient_user_id) {
            throw new AppError(
              ERROR_CODES.ASSESSMENT_STATE_CONFLICT,
              "This user is not the assigned supervisor of this project.",
            );
          }
          outstandingCount =
            data.students.length - data.supervisorSubmittedCount;
          if (outstandingCount <= 0) {
            throw new AppError(
              ERROR_CODES.ASSESSMENT_STATE_CONFLICT,
              "The supervisor has no outstanding assessments on this project.",
            );
          }
        }
        const [institution, recipient] = await Promise.all([
          tx.institutions.findFirst({
            where: { id: scope.institutionId },
            select: { name: true },
          }),
          tx.users.findFirst({
            where: {
              id: recipient_user_id,
              institution_id: scope.institutionId,
            },
            select: { email: true, full_name: true },
          }),
        ]);
        if (recipient === null) throw projectNotFound();
        await tx.transactional_outbox_events.create({
          data: {
            institution_id: scope.institutionId,
            event_type: ASSESSMENT_REMINDER_NOTIFICATION_EVENT,
            aggregate_type: "project",
            aggregate_id: data.projectId,
            payload_jsonb: {
              institution_id: scope.institutionId,
              institution_name: institution?.name ?? "Clario institution",
              email: recipient.email,
              full_name: recipient.full_name,
              programme_name: scope.programmeName,
              programme_code: scope.programmeCode,
              academic_session_label: scope.academicSessionLabel,
              deep_link_path:
                recipient_type === "EXAMINER"
                  ? `/examiner/projects/${data.projectId}`
                  : `/supervisor/projects/${data.projectId}/assessments`,
              project_id: data.projectId,
              recipient_type,
              outstanding_count: outstandingCount,
            } satisfies Prisma.InputJsonObject,
          },
        });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.ASSESSMENT_REMINDER_SENT,
            targetEntityType: "project",
            targetEntityId: data.projectId,
            projectId: data.projectId,
            isConfidentialAcademicPayload: true,
            resultingState: {
              recipient_type,
              recipient_user_id,
              outstanding_count: outstandingCount,
              readiness_status: data.readinessStatus,
            },
          },
        );
        return {
          project_id: data.projectId,
          recipient_type,
          recipient_user_id,
          outstanding_count: outstandingCount,
          reminder_sent: true,
        };
      },
    );
  }
}
