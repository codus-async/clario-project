import {
  AcademicEntityStatus,
  AssessmentSubmissionStatus,
  ProjectLifecycleStatus,
  ProjectType,
  ResultApprovalStatus,
  RoleCode,
  type SupervisorAssessmentDto,
  type SupervisorAssessmentsDto,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import { SUPERVISOR_ASSESSMENT_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import { loadProjectAccess } from "../coordinator/project-access.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import {
  assessmentPublishedLocked,
  assessmentStateConflict,
  assessmentValidationError,
  assertAssessmentEditReason,
  auditCriterionScores,
  flipProjectToReapproval,
  materialiseAssessmentStructureLock,
  notifyCoordinatorsOfAssessment,
  parseStoredCriterionScores,
  translateAssessmentTriggerError,
  validateCriterionScores,
} from "./assessment-common.js";
import type { AssessmentStructureService } from "./assessment-structure.service.js";
import type { SupervisorAssessmentStructureWire } from "./assessment-structure.types.js";
import { handleAssessmentSubmittedInTransaction } from "./consolidation-engine.js";
import type { WorkspaceDependencies } from "./document.service.js";
import { normalizeDecimal4dp } from "./late-penalty-calculation.js";
import type {
  GetSupervisorAssessmentsCommand,
  SaveSupervisorAssessmentDraftCommand,
  SubmitSupervisorAssessmentCommand,
  SupervisorAssessmentResult,
  SupervisorAssessmentsResult,
} from "./supervisor-assessment.types.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Supervisor performance assessment (F-56 + F-39, FR-129–FR-132,
 * FR-193–FR-198, BR-17/BR-18/BR-21/BR-NEW-03), Slice 6 Step 5.
 *
 * `GET /supervisor/projects/{id}/assessments` returns one sheet
 * per student by construction — individual projects one row,
 * group projects one per ACTIVE member (F-39, decision 2) —
 * generated on read (FR-129) without a write, so an untouched
 * sheet reads PENDING with a null assessment_id. `PUT
 * .../students/{student_user_id}/assessment/draft` autosaves one
 * student's partial scores/feedback; `POST .../submit` formally
 * submits — or edits a submitted sheet (FR-197) — with the full
 * sheet. Scores validate against the live assessment structure
 * (F-51; defaults when unconfigured, locked once any assessment
 * is submitted, FR-177): every criterion_id must exist and each
 * awarded score must be ≤ the criterion max. Arithmetic is
 * integer ten-thousandths only via the shared assessment
 * machinery (Step 4); wire values are exact NUMERIC(10,4)
 * strings and client totals are rejected by the strict schemas.
 *
 * Gates: ACTIVE supervision history only (SEC-12) — reassignment
 * mid-assessment revokes the former supervisor immediately and
 * the new supervisor inherits drafts and submitted sheets,
 * editable with reason (decision 14); cross-tenant/nonexistent
 * projects and off-roster students are indistinguishable 404s.
 * Submit requires every criterion scored + feedback 15–3,000
 * (F-56 §D). No lifecycle gate before publication: performance
 * is evaluated throughout supervision (PS-21/PS-22) and the hard
 * gate is consolidation/approval (OD-07, Step 6/7); the optional
 * structure due date only drives the overdue flag (FR-198),
 * never a block. Drafts close once submitted; edits go through
 * submit with a mandatory edit reason (10–500, FR-197), revision
 * increments, `submitted_at` keeps the first submission. An edit
 * after result approval flips the project to
 * PENDING_COORDINATOR_REAPPROVAL (BR-NEW-03: service pre-check +
 * the BR-21 DB trigger as backstop, translated to clean errors,
 * never 500); after publication every write is 409
 * BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION. CLOSED sessions stay
 * writable under the narrow examination carve-out (decision 20);
 * archived programmes block writes 409 (reads still served).
 *
 * Blindness (FR-195/BR-17): examiner scores/feedback and late
 * penalties are never loaded; the strict shared DTOs pin the
 * response to the supervisor's own per-student sheets. IA/PA are
 * PEP-denied and denied again by role. Students see nothing
 * until publication (Step 7). Audit carries IDs/scores/status/
 * revision only — never feedback/comment text; the coordinator
 * outbox payload is summary + deep link only (FR-196/FR-248).
 * Writes run under the institution lifecycle lock, so concurrent
 * submits serialise (exactly one first submission per student;
 * later ones are edits and must carry an edit reason).
 */

interface AssessmentRow {
  id: string;
  student_registration_id: string;
  student_user_id: string;
  supervisor_user_id: string;
  criterion_scores_jsonb: unknown;
  supervisor_total_score: { toString(): string };
  qualitative_feedback: string | null;
  status: string;
  revision_number: number;
  edit_reason: string | null;
  submitted_at: Date | null;
  last_edited_at: Date | null;
  updated_at: Date;
}

const ASSESSMENT_SELECT = {
  id: true,
  student_registration_id: true,
  student_user_id: true,
  supervisor_user_id: true,
  criterion_scores_jsonb: true,
  supervisor_total_score: true,
  qualitative_feedback: true,
  status: true,
  revision_number: true,
  edit_reason: true,
  submitted_at: true,
  last_edited_at: true,
  updated_at: true,
} as const;

interface RosterStudent {
  studentRegistrationId: string;
  studentUserId: string;
  fullName: string;
  matriculationNumber: string;
  isDesignatedSubmitter: boolean;
}

interface AssessmentContext {
  programmeId: string;
  academicSessionId: string;
  projectType: string;
  lifecycleStatus: string;
  resultApprovalStatus: string;
  structure: SupervisorAssessmentStructureWire;
  students: RosterStudent[];
  rowsByRegistrationId: Map<string, AssessmentRow>;
}

export class SupervisorAssessmentService {
  private readonly deps: WorkspaceDependencies;
  private readonly assessmentStructureService: AssessmentStructureService;

  constructor(options: {
    dependencies: WorkspaceDependencies;
    assessmentStructureService: AssessmentStructureService;
  }) {
    this.deps = options.dependencies;
    this.assessmentStructureService = options.assessmentStructureService;
  }

  private assertSupervisorCommand(command: WorkspaceCommandBase): void {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      command.actor.activeRole !== RoleCode.PROJECT_SUPERVISOR
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Supervisor assessment routes require an active PROJECT_SUPERVISOR role in the session's own tenant (SEC-12).",
      );
    }
  }

  /**
   * Resolves relationship + (for writes) gates + rubric + roster +
   * existing per-student sheets inside the caller's transaction.
   * Never loads examiner scores or penalties (BR-17).
   */
  private async loadContext(
    tx: Tx,
    command: WorkspaceCommandBase & { projectId: string },
    options: { write: boolean },
  ): Promise<AssessmentContext> {
    const access = await loadProjectAccess(tx, {
      institutionId: command.institutionId,
      projectId: command.projectId,
      userId: command.actor.userId,
      activeRole: command.actor.activeRole,
    });
    if (access.relationship !== "ASSIGNED_SUPERVISOR") {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "This project is outside your assignment scope (SEC-12).",
      );
    }

    const project = await tx.projects.findFirst({
      where: { id: command.projectId, institution_id: command.institutionId },
      select: {
        lifecycle_status: true,
        result_approval_status: true,
        published_at: true,
      },
    });
    if (project === null) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
    }
    if (options.write) {
      // Decision 20 carve-out: CLOSED sessions writable for
      // examination/results; archived programmes still block.
      if (access.project.programmeStatus !== AcademicEntityStatus.ACTIVE) {
        throw new AppError(
          ERROR_CODES.PROGRAMME_ARCHIVED,
          "This programme is archived; no examination or results work can be recorded under it.",
        );
      }
      if (
        project.result_approval_status === ResultApprovalStatus.PUBLISHED ||
        project.published_at !== null ||
        project.lifecycle_status ===
          ProjectLifecycleStatus.RESULTS_PUBLISHED ||
        project.lifecycle_status === ProjectLifecycleStatus.COMPLETED
      ) {
        throw assessmentPublishedLocked();
      }
    }

    const isGroup = access.project.projectType === ProjectType.GROUP;
    const [structure, registrations, members, rows] = await Promise.all([
      this.assessmentStructureService.getSupervisorStructure(tx, {
        institutionId: command.institutionId,
        programmeId: access.project.programmeId,
        academicSessionId: access.project.academicSessionId,
      }),
      tx.student_project_registrations.findMany({
        where: {
          institution_id: command.institutionId,
          project_id: command.projectId,
        },
        select: {
          id: true,
          student_user_id: true,
          matriculation_number: true,
        },
      }),
      isGroup
        ? tx.project_group_members.findMany({
            where: {
              institution_id: command.institutionId,
              project_id: command.projectId,
              member_status: "ACTIVE",
            },
            select: {
              student_registration_id: true,
              is_designated_submitter: true,
            },
          })
        : Promise.resolve(
            [] as {
              student_registration_id: string;
              is_designated_submitter: boolean;
            }[],
          ),
      tx.supervisor_assessments.findMany({
        where: {
          institution_id: command.institutionId,
          project_id: command.projectId,
        },
        select: ASSESSMENT_SELECT,
      }),
    ]);

    const memberByRegistration = new Map(
      members.map((m) => [m.student_registration_id, m]),
    );
    const rosterRegistrations = registrations
      .filter((r) => !isGroup || memberByRegistration.has(r.id))
      .sort((a, b) =>
        a.matriculation_number.localeCompare(b.matriculation_number),
      );
    const users =
      rosterRegistrations.length === 0
        ? []
        : await tx.users.findMany({
            where: {
              institution_id: command.institutionId,
              id: { in: rosterRegistrations.map((r) => r.student_user_id) },
            },
            select: { id: true, full_name: true },
          });
    const userById = new Map(users.map((u) => [u.id, u]));

    return {
      programmeId: access.project.programmeId,
      academicSessionId: access.project.academicSessionId,
      projectType: access.project.projectType,
      lifecycleStatus: project.lifecycle_status,
      resultApprovalStatus: project.result_approval_status,
      structure,
      students: rosterRegistrations.map((registration) => ({
        studentRegistrationId: registration.id,
        studentUserId: registration.student_user_id,
        fullName:
          userById.get(registration.student_user_id)?.full_name ??
          "Unknown student",
        matriculationNumber: registration.matriculation_number,
        isDesignatedSubmitter:
          memberByRegistration.get(registration.id)
            ?.is_designated_submitter ?? false,
      })),
      rowsByRegistrationId: new Map(
        rows.map((row) => [row.student_registration_id, row]),
      ),
    };
  }

  private resolveStudent(
    context: AssessmentContext,
    studentUserId: string,
  ): { student: RosterStudent; existing: AssessmentRow | null } {
    const student = context.students.find(
      (s) => s.studentUserId === studentUserId,
    );
    if (student === undefined) {
      // Off-roster, cross-project and nonexistent students are
      // indistinguishable (no roster probing).
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Student not found on this project.",
      );
    }
    const existing =
      context.rowsByRegistrationId.get(student.studentRegistrationId) ??
      null;
    if (
      existing?.status === AssessmentSubmissionStatus.PUBLISHED_LOCKED
    ) {
      throw assessmentPublishedLocked();
    }
    return { student, existing };
  }

  private toWire(
    context: AssessmentContext,
    projectId: string,
    student: RosterStudent,
    row: AssessmentRow | null,
    resultApprovalStatus: string,
  ): SupervisorAssessmentDto {
    return {
      assessment_id: row?.id ?? null,
      project_id: projectId,
      student_registration_id: student.studentRegistrationId,
      student_user_id: student.studentUserId,
      student_full_name: student.fullName,
      matriculation_number: student.matriculationNumber,
      is_designated_submitter: student.isDesignatedSubmitter,
      supervisor_user_id: row?.supervisor_user_id ?? null,
      status: (row?.status ??
        AssessmentSubmissionStatus.PENDING) as SupervisorAssessmentDto["status"],
      criterion_scores:
        row === null
          ? []
          : parseStoredCriterionScores(row.criterion_scores_jsonb, "supervisor"),
      supervisor_total_score:
        row === null
          ? "0.0000"
          : normalizeDecimal4dp(row.supervisor_total_score.toString()),
      supervisor_max_marks: normalizeDecimal4dp(
        context.structure.supervisor_max_marks,
      ),
      qualitative_feedback: row?.qualitative_feedback ?? null,
      revision_number: row?.revision_number ?? 1,
      edit_reason: row?.edit_reason ?? null,
      result_approval_status:
        resultApprovalStatus as SupervisorAssessmentDto["result_approval_status"],
      submitted_at: row?.submitted_at?.toISOString() ?? null,
      last_edited_at: row?.last_edited_at?.toISOString() ?? null,
      updated_at: row?.updated_at.toISOString() ?? null,
    };
  }

  private snapshot(
    student: RosterStudent,
    row: AssessmentRow | null,
  ): Record<string, AuditStateSnapshot> {
    if (row === null) {
      return {
        status: AssessmentSubmissionStatus.PENDING,
        student_registration_id: student.studentRegistrationId,
        student_user_id: student.studentUserId,
      };
    }
    return {
      status: row.status,
      student_registration_id: row.student_registration_id,
      student_user_id: row.student_user_id,
      supervisor_user_id: row.supervisor_user_id,
      criterion_scores: auditCriterionScores(
        parseStoredCriterionScores(row.criterion_scores_jsonb, "supervisor"),
      ),
      supervisor_total_score: normalizeDecimal4dp(
        row.supervisor_total_score.toString(),
      ),
      revision_number: row.revision_number,
    };
  }

  /**
   * Creates the per-student row on first draft/submit or updates
   * it in place, stamping the ACTIVE supervisor as scorer
   * (decision 14 inheritance). Trigger exceptions are translated,
   * never leaked as 500.
   */
  private async upsertAssessment(
    tx: Tx,
    command: WorkspaceCommandBase & { projectId: string },
    student: RosterStudent,
    existing: AssessmentRow | null,
    data: Record<string, unknown>,
  ): Promise<AssessmentRow> {
    try {
      if (existing === null) {
        return await tx.supervisor_assessments.create({
          data: {
            institution_id: command.institutionId,
            project_id: command.projectId,
            student_registration_id: student.studentRegistrationId,
            student_user_id: student.studentUserId,
            supervisor_user_id: command.actor.userId,
            ...data,
          } as Prisma.supervisor_assessmentsUncheckedCreateInput,
          select: ASSESSMENT_SELECT,
        });
      }
      return await tx.supervisor_assessments.update({
        where: { id: existing.id },
        data: {
          supervisor_user_id: command.actor.userId,
          ...data,
        } as Prisma.supervisor_assessmentsUncheckedUpdateInput,
        select: ASSESSMENT_SELECT,
      });
    } catch (error) {
      return translateAssessmentTriggerError(error, "FR-197");
    }
  }

  /** `GET /supervisor/projects/{id}/assessments` (FR-129/FR-194). */
  async getAssessments(
    command: GetSupervisorAssessmentsCommand,
  ): Promise<SupervisorAssessmentsResult> {
    this.assertSupervisorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(tx, command, {
          write: false,
        });
        const assessments = context.students.map((student) =>
          this.toWire(
            context,
            command.projectId,
            student,
            context.rowsByRegistrationId.get(
              student.studentRegistrationId,
            ) ?? null,
            context.resultApprovalStatus,
          ),
        );
        const submittedCount = assessments.filter(
          (a) =>
            a.status === AssessmentSubmissionStatus.SUBMITTED ||
            a.status === AssessmentSubmissionStatus.PUBLISHED_LOCKED,
        ).length;
        const dueUtc = context.structure.supervisor_assessment_due_utc;
        const result: SupervisorAssessmentsDto = {
          project_id: command.projectId,
          project_type:
            context.projectType as SupervisorAssessmentsDto["project_type"],
          lifecycle_status:
            context.lifecycleStatus as SupervisorAssessmentsDto["lifecycle_status"],
          result_approval_status:
            context.resultApprovalStatus as SupervisorAssessmentsDto["result_approval_status"],
          assessment_structure: {
            is_configured: context.structure.is_configured,
            is_locked: context.structure.is_locked,
            supervisor_max_marks: normalizeDecimal4dp(
              context.structure.supervisor_max_marks,
            ),
            supervisor_criteria: context.structure.supervisor_criteria,
            supervisor_assessment_due_utc: dueUtc,
          },
          student_count: assessments.length,
          submitted_count: submittedCount,
          is_overdue:
            dueUtc !== null &&
            new Date(dueUtc).getTime() < Date.now() &&
            submittedCount < assessments.length,
          assessments,
        };
        return result;
      },
    );
  }

  /**
   * `PUT /supervisor/projects/{id}/students/{student_user_id}/
   * assessment/draft` (FR-193/FR-194).
   */
  async saveDraft(
    command: SaveSupervisorAssessmentDraftCommand,
  ): Promise<SupervisorAssessmentResult> {
    this.assertSupervisorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.loadContext(tx, command, {
          write: true,
        });
        const { student, existing } = this.resolveStudent(
          context,
          command.studentUserId,
        );
        if (
          existing !== null &&
          existing.status !== AssessmentSubmissionStatus.PENDING &&
          existing.status !== AssessmentSubmissionStatus.DRAFT
        ) {
          throw assessmentStateConflict(
            "A submitted assessment is edited through the submit endpoint with an edit_reason (FR-197), not the draft endpoint.",
          );
        }

        const scored =
          command.body.criterion_scores === undefined
            ? {
                scores:
                  existing === null
                    ? []
                    : parseStoredCriterionScores(
                        existing.criterion_scores_jsonb,
                        "supervisor",
                      ),
                subtotal:
                  existing === null
                    ? "0.0000"
                    : normalizeDecimal4dp(
                        existing.supervisor_total_score.toString(),
                      ),
              }
            : validateCriterionScores(
                "criterion_scores",
                context.structure.supervisor_criteria,
                command.body.criterion_scores,
              );
        const feedback =
          command.body.qualitative_feedback === undefined
            ? (existing?.qualitative_feedback ?? null)
            : command.body.qualitative_feedback;
        const row = await this.upsertAssessment(
          tx,
          command,
          student,
          existing,
          {
            criterion_scores_jsonb: scored.scores,
            supervisor_total_score: scored.subtotal,
            qualitative_feedback: feedback,
            status: AssessmentSubmissionStatus.DRAFT,
            updated_at: new Date(),
          },
        );
        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: command.institutionId,
          programmeId: context.programmeId,
          academicSessionId: context.academicSessionId,
          projectId: command.projectId,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.SUPERVISOR_ASSESSMENT_DRAFT_SAVED,
          targetEntityType: "supervisor_assessment",
          targetEntityId: row.id,
          previousState: this.snapshot(student, existing),
          resultingState: this.snapshot(student, row),
          isConfidentialAcademicPayload: true,
        });
        return this.toWire(
          context,
          command.projectId,
          student,
          row,
          context.resultApprovalStatus,
        );
      },
    );
  }

  /**
   * `POST /supervisor/projects/{id}/students/{student_user_id}/
   * assessment/submit` (FR-196/FR-197).
   */
  async submit(
    command: SubmitSupervisorAssessmentCommand,
  ): Promise<SupervisorAssessmentResult> {
    this.assertSupervisorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.loadContext(tx, command, {
          write: true,
        });
        const { student, existing } = this.resolveStudent(
          context,
          command.studentUserId,
        );
        const isEdit =
          existing?.status === AssessmentSubmissionStatus.SUBMITTED;
        assertAssessmentEditReason(isEdit, command.body.edit_reason, "FR-197");

        const scored = validateCriterionScores(
          "criterion_scores",
          context.structure.supervisor_criteria,
          command.body.criterion_scores,
        );
        if (
          scored.scores.length !==
          context.structure.supervisor_criteria.length
        ) {
          throw assessmentValidationError(
            "criterion_scores",
            "Every supervisor criterion must be scored before formal submission (FR-196).",
          );
        }

        const now = new Date();
        const wasApproved =
          context.resultApprovalStatus ===
          ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION;
        const row = await this.upsertAssessment(
          tx,
          command,
          student,
          existing,
          {
            criterion_scores_jsonb: scored.scores,
            supervisor_total_score: scored.subtotal,
            qualitative_feedback: command.body.qualitative_feedback,
            status: AssessmentSubmissionStatus.SUBMITTED,
            revision_number: isEdit
              ? (existing?.revision_number ?? 1) + 1
              : (existing?.revision_number ?? 1),
            edit_reason: isEdit ? command.body.edit_reason : null,
            submitted_at: existing?.submitted_at ?? now,
            last_edited_at: isEdit
              ? now
              : (existing?.last_edited_at ?? null),
            updated_at: now,
          },
        );

        await materialiseAssessmentStructureLock(tx, {
          institutionId: command.institutionId,
          programmeId: context.programmeId,
          academicSessionId: context.academicSessionId,
        });

        let resultApprovalStatus = context.resultApprovalStatus;
        if (isEdit && wasApproved) {
          resultApprovalStatus = await flipProjectToReapproval(
            tx,
            command.projectId,
            now,
          );
        }
        // F-58 (Step 6): the completing submission consolidates
        // automatically (FR-202); an edit after consolidation
        // invalidates it, an edit after approval recalculates into
        // re-approval (BR-NEW-03).
        resultApprovalStatus =
          await handleAssessmentSubmittedInTransaction(
            tx,
            {
              actor: command.actor,
              auditAppend: this.deps.auditWriter.appendAuditRecord,
              structureService: this.assessmentStructureService,
            },
            {
              institutionId: command.institutionId,
              projectId: command.projectId,
              isEdit,
              previousResultApprovalStatus: context.resultApprovalStatus,
            },
          );

        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: command.institutionId,
          programmeId: context.programmeId,
          academicSessionId: context.academicSessionId,
          projectId: command.projectId,
          actor: command.actor,
          actionCode: isEdit
            ? AUDIT_ACTIONS.SUPERVISOR_ASSESSMENT_EDITED
            : AUDIT_ACTIONS.SUPERVISOR_ASSESSMENT_SUBMITTED,
          targetEntityType: "supervisor_assessment",
          targetEntityId: row.id,
          previousState: {
            ...this.snapshot(student, existing),
            result_approval_status: context.resultApprovalStatus,
          },
          resultingState: {
            ...this.snapshot(student, row),
            result_approval_status: resultApprovalStatus,
          },
          justificationReason: isEdit ? command.body.edit_reason : null,
          isConfidentialAcademicPayload: true,
        });

        await notifyCoordinatorsOfAssessment(tx, {
          institutionId: command.institutionId,
          programmeId: context.programmeId,
          academicSessionId: context.academicSessionId,
          projectId: command.projectId,
          eventType: SUPERVISOR_ASSESSMENT_NOTIFICATION_EVENT,
          action:
            isEdit && wasApproved
              ? "REAPPROVAL_REQUIRED"
              : isEdit
                ? "EDITED"
                : "SUBMITTED",
        });

        return this.toWire(
          context,
          command.projectId,
          student,
          row,
          resultApprovalStatus,
        );
      },
    );
  }
}
