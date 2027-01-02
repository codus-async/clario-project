import {
  AcademicEntityStatus,
  AssessmentSubmissionStatus,
  ProjectLifecycleStatus,
  ResultApprovalStatus,
  RoleCode,
  type ExaminerAssessmentDto,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import { EXAMINER_ASSESSMENT_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import { loadProjectAccess } from "../coordinator/project-access.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import type { AssessmentCriterionBody } from "./assessment-structure.schemas.js";
import type { AssessmentStructureService } from "./assessment-structure.service.js";
import type { WorkspaceDependencies } from "./document.service.js";
import {
  storedCriterionScoresSchema,
  type CriterionScoreInput,
  type StoredCriterionScore,
} from "./examiner-assessment.schemas.js";
import type {
  ExaminerAssessmentResult,
  SaveExaminerAssessmentDraftCommand,
  SubmitExaminerAssessmentCommand,
} from "./examiner-assessment.types.js";
import {
  formatTenThousandths,
  normalizeDecimal4dp,
  parseDecimalToTenThousandths,
} from "./late-penalty-calculation.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Examiner assessment (F-52–F-55, FR-178–FR-192, BR-17/BR-19/
 * BR-21/BR-NEW-03), Slice 6 Step 4.
 *
 * `PUT /examiner/projects/{id}/assessment/draft` autosaves partial
 * document/defence criterion scores + formal feedback (FR-185:
 * document before defence, defence after); `POST
 * .../assessment/submit` formally submits — or edits a submitted
 * assessment (FR-189) — with the full sheet. Scores validate
 * against the live assessment structure (F-51; defaults when
 * unconfigured, locked once any assessment is submitted, FR-177):
 * every criterion_id must exist in its component and each awarded
 * score must be ≤ the criterion max. Arithmetic is integer
 * ten-thousandths only; wire values are exact NUMERIC(10,4)
 * strings (FR-184/FR-186, AGENTS.md §3.4).
 *
 * Gates: ACTIVE appointment only (SEC-13; removed/unassigned
 * in-tenant 403, cross-tenant 404); document scores require the
 * approved final version, which is pinned as
 * `evaluated_final_submission_version_id` (FR-107/FR-178); defence
 * scores require the defence COMPLETED (decision 11); submit
 * requires every criterion scored + feedback 20–5,000 (FR-187).
 * Drafts close once submitted — edits go through submit with a
 * mandatory edit reason (10–500, FR-189), revision increments, and
 * `submitted_at` keeps the first submission. An edit after result
 * approval flips the project to PENDING_COORDINATOR_REAPPROVAL
 * (BR-NEW-03: service pre-check + the BR-21 DB trigger as backstop,
 * translated to clean errors, never 500); after publication the
 * assessment is PUBLISHED_LOCKED and every write is 409
 * BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION. CLOSED sessions stay
 * writable under the narrow examination carve-out (decision 20);
 * archived programmes block 409.
 *
 * Blindness (decision 12, FR-171/BR-17): supervisor/co-examiner
 * scores, penalties and supervisory feedback are never loaded;
 * the strict shared DTO pins the response to the examiner's own
 * sheet. IA/PA are PEP-denied and denied again by role. Students
 * see nothing. Audit carries IDs/scores/status/revision only —
 * never feedback/comment text; the coordinator outbox payload is
 * summary + deep link only (FR-188/FR-190/FR-248). All writes run
 * under the institution lifecycle lock, so concurrent submits
 * serialise (exactly one first submission; later ones are edits
 * and must carry an edit reason).
 */

interface AssessmentRow {
  id: string;
  examiner_appointment_id: string;
  evaluated_final_submission_version_id: string | null;
  document_criterion_scores_jsonb: unknown;
  document_subtotal_score: { toString(): string };
  defence_criterion_scores_jsonb: unknown;
  defence_subtotal_score: { toString(): string };
  examiner_total_score: { toString(): string };
  formal_examination_feedback: string | null;
  status: string;
  revision_number: number;
  edit_reason: string | null;
  submitted_at: Date | null;
  last_edited_at: Date | null;
  updated_at: Date;
}

const ASSESSMENT_SELECT = {
  id: true,
  examiner_appointment_id: true,
  evaluated_final_submission_version_id: true,
  document_criterion_scores_jsonb: true,
  document_subtotal_score: true,
  defence_criterion_scores_jsonb: true,
  defence_subtotal_score: true,
  examiner_total_score: true,
  formal_examination_feedback: true,
  status: true,
  revision_number: true,
  edit_reason: true,
  submitted_at: true,
  last_edited_at: true,
  updated_at: true,
} as const;

interface AssessmentContext {
  appointmentId: string;
  programmeId: string;
  academicSessionId: string;
  lifecycleStatus: string;
  resultApprovalStatus: string;
  publishedAt: Date | null;
  defenceStatus: string | null;
  evaluatedFinalVersionId: string | null;
  documentCriteria: AssessmentCriterionBody[];
  defenceCriteria: AssessmentCriterionBody[];
  documentMaxMarks: string;
  defenceMaxMarks: string;
  existing: AssessmentRow | null;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function stateConflict(message: string): AppError {
  return new AppError(ERROR_CODES.ASSESSMENT_STATE_CONFLICT, message);
}

function publishedLocked(): AppError {
  return new AppError(
    ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
    "This project's results have been published; the assessment is locked (BR-21).",
  );
}

/** Translates BR-21 trigger exceptions to clean errors (never 500). */
function translateTriggerError(error: unknown): never {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("PUBLICATION_LOCK_VIOLATION")) {
    throw publishedLocked();
  }
  if (message.includes("mandatory edit_reason")) {
    throw validationError(
      "edit_reason",
      "Editing a submitted assessment requires an edit_reason of 10–500 characters (FR-189).",
    );
  }
  throw error;
}

export class ExaminerAssessmentService {
  private readonly deps: WorkspaceDependencies;
  private readonly assessmentStructureService: AssessmentStructureService;

  constructor(options: {
    dependencies: WorkspaceDependencies;
    assessmentStructureService: AssessmentStructureService;
  }) {
    this.deps = options.dependencies;
    this.assessmentStructureService = options.assessmentStructureService;
  }

  private assertExaminerCommand(command: WorkspaceCommandBase): void {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      command.actor.activeRole !== RoleCode.PROJECT_EXAMINER
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Examiner assessment routes require an active PROJECT_EXAMINER role in the session's own tenant (SEC-13).",
      );
    }
  }

  /**
   * Resolves relationship + write gates + rubric + pinned final
   * version inside the caller's transaction. Never loads another
   * assessor's scores (BR-17).
   */
  private async loadContext(
    tx: Tx,
    command: WorkspaceCommandBase & { projectId: string },
  ): Promise<AssessmentContext> {
    const access = await loadProjectAccess(tx, {
      institutionId: command.institutionId,
      projectId: command.projectId,
      userId: command.actor.userId,
      activeRole: command.actor.activeRole,
      includeExaminer: true,
    });
    const appointmentId = access.examinerAppointmentId;
    if (appointmentId === null) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "This project is outside your assignment scope (SEC-13).",
      );
    }
    // Decision 20 carve-out: CLOSED sessions writable for
    // examination/results; archived programmes still block.
    if (access.project.programmeStatus !== AcademicEntityStatus.ACTIVE) {
      throw new AppError(
        ERROR_CODES.PROGRAMME_ARCHIVED,
        "This programme is archived; no examination or results work can be recorded under it.",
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
    if (
      project.result_approval_status === ResultApprovalStatus.PUBLISHED ||
      project.published_at !== null ||
      project.lifecycle_status === ProjectLifecycleStatus.RESULTS_PUBLISHED ||
      project.lifecycle_status === ProjectLifecycleStatus.COMPLETED
    ) {
      throw publishedLocked();
    }
    if (
      project.lifecycle_status !== ProjectLifecycleStatus.FINAL_SUBMITTED &&
      project.lifecycle_status !== ProjectLifecycleStatus.UNDER_EXAMINATION &&
      project.lifecycle_status !== ProjectLifecycleStatus.RESULTS_APPROVED
    ) {
      throw stateConflict(
        "Examiner assessment requires a final-submitted project under examination.",
      );
    }

    const [structure, defence, existing, evaluatedFinalVersionId] =
      await Promise.all([
        this.assessmentStructureService.getExaminerStructure(tx, {
          institutionId: command.institutionId,
          programmeId: access.project.programmeId,
          academicSessionId: access.project.academicSessionId,
        }),
        tx.defence_schedules.findFirst({
          where: {
            institution_id: command.institutionId,
            project_id: command.projectId,
          },
          select: { status: true },
        }),
        tx.examiner_assessments.findFirst({
          where: {
            institution_id: command.institutionId,
            examiner_appointment_id: appointmentId,
          },
          select: ASSESSMENT_SELECT,
        }),
        this.findApprovedFinalVersionId(tx, command, access.project),
      ]);

    if (existing?.status === AssessmentSubmissionStatus.PUBLISHED_LOCKED) {
      throw publishedLocked();
    }
    return {
      appointmentId,
      programmeId: access.project.programmeId,
      academicSessionId: access.project.academicSessionId,
      lifecycleStatus: project.lifecycle_status,
      resultApprovalStatus: project.result_approval_status,
      publishedAt: project.published_at,
      defenceStatus: defence?.status ?? null,
      evaluatedFinalVersionId,
      documentCriteria: structure.examiner_document_criteria,
      defenceCriteria: structure.examiner_defence_criteria,
      documentMaxMarks: structure.examiner_document_max_marks,
      defenceMaxMarks: structure.examiner_defence_max_marks,
      existing,
    };
  }

  /** Approved final version identity (FR-107), as in F-50 package. */
  private async findApprovedFinalVersionId(
    tx: Tx,
    command: WorkspaceCommandBase & { projectId: string },
    project: { programmeId: string; academicSessionId: string },
  ): Promise<string | null> {
    const milestone = await tx.programme_milestones.findFirst({
      where: {
        institution_id: command.institutionId,
        programme_id: project.programmeId,
        academic_session_id: project.academicSessionId,
        milestone_type: "FINAL_SUBMISSION",
      },
      select: { id: true },
    });
    if (milestone === null) return null;
    const state = await tx.project_milestone_states.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: command.projectId,
        milestone_id: milestone.id,
      },
      select: { approved_version_id: true },
    });
    if (state?.approved_version_id == null) return null;
    const version = await tx.submission_versions.findFirst({
      where: {
        id: state.approved_version_id,
        institution_id: command.institutionId,
        project_id: command.projectId,
        milestone_id: milestone.id,
        review_decision: "APPROVED",
      },
      select: { id: true },
    });
    return version?.id ?? null;
  }

  private parseStoredScores(value: unknown): StoredCriterionScore[] {
    const parsed = storedCriterionScoresSchema.safeParse(value);
    if (!parsed.success) {
      // JSONB has no DB integrity; a row this service did not write
      // fails closed rather than serialising unvalidated scores.
      throw new AppError(
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "The stored examiner assessment is invalid and cannot be read.",
      );
    }
    return parsed.data;
  }

  /**
   * Validates supplied scores against the component criteria and
   * returns stored-form scores (structure order) + exact subtotal.
   */
  private validateScores(
    field: "document_criterion_scores" | "defence_criterion_scores",
    criteria: AssessmentCriterionBody[],
    inputs: CriterionScoreInput[],
  ): { scores: StoredCriterionScore[]; subtotal: string } {
    const byId = new Map(criteria.map((c) => [c.criterion_id, c]));
    const awarded = new Map<string, StoredCriterionScore>();
    for (const input of inputs) {
      const criterion = byId.get(input.criterion_id);
      if (criterion === undefined) {
        throw validationError(
          field,
          `Unknown criterion_id "${input.criterion_id}" for this component; score against the current assessment structure (F-51).`,
        );
      }
      if (
        parseDecimalToTenThousandths(input.awarded_score) >
        parseDecimalToTenThousandths(criterion.max_marks)
      ) {
        throw validationError(
          field,
          `Criterion "${input.criterion_id}" awarded_score ${input.awarded_score} exceeds its maximum ${criterion.max_marks}.`,
        );
      }
      awarded.set(input.criterion_id, {
        criterion_id: input.criterion_id,
        awarded_score: normalizeDecimal4dp(input.awarded_score),
        max_marks: normalizeDecimal4dp(criterion.max_marks),
        comment: input.comment,
      });
    }
    const scores = [...criteria]
      .sort((a, b) => a.sequence_order - b.sequence_order)
      .flatMap((criterion) => {
        const score = awarded.get(criterion.criterion_id);
        return score === undefined ? [] : [score];
      });
    const subtotalTenThousandths = scores.reduce(
      (sum, score) => sum + parseDecimalToTenThousandths(score.awarded_score),
      0,
    );
    return { scores, subtotal: formatTenThousandths(subtotalTenThousandths) };
  }

  private assertComponentGates(
    context: AssessmentContext,
    documentScores: StoredCriterionScore[],
    defenceScores: StoredCriterionScore[],
  ): void {
    if (
      documentScores.length > 0 &&
      context.evaluatedFinalVersionId === null
    ) {
      throw stateConflict(
        "Document scores require the approved final submission version (FR-107/FR-178).",
      );
    }
    if (defenceScores.length > 0 && context.defenceStatus !== "COMPLETED") {
      throw stateConflict(
        "Defence scores can only be recorded after the coordinator marks the defence COMPLETED (F-49).",
      );
    }
  }

  private toWire(
    context: AssessmentContext,
    row: AssessmentRow,
    projectId: string,
    resultApprovalStatus: string,
  ): ExaminerAssessmentDto {
    const documentMax = parseDecimalToTenThousandths(context.documentMaxMarks);
    const defenceMax = parseDecimalToTenThousandths(context.defenceMaxMarks);
    return {
      assessment_id: row.id,
      appointment_id: row.examiner_appointment_id,
      project_id: projectId,
      status: row.status as ExaminerAssessmentDto["status"],
      document_criterion_scores: this.parseStoredScores(
        row.document_criterion_scores_jsonb,
      ),
      document_subtotal_score: normalizeDecimal4dp(
        row.document_subtotal_score.toString(),
      ),
      document_max_marks: normalizeDecimal4dp(context.documentMaxMarks),
      defence_criterion_scores: this.parseStoredScores(
        row.defence_criterion_scores_jsonb,
      ),
      defence_subtotal_score: normalizeDecimal4dp(
        row.defence_subtotal_score.toString(),
      ),
      defence_max_marks: normalizeDecimal4dp(context.defenceMaxMarks),
      examiner_total_score: normalizeDecimal4dp(
        row.examiner_total_score.toString(),
      ),
      examiner_max_marks: formatTenThousandths(documentMax + defenceMax),
      formal_examination_feedback: row.formal_examination_feedback,
      evaluated_final_submission_version_id:
        row.evaluated_final_submission_version_id,
      revision_number: row.revision_number,
      edit_reason: row.edit_reason,
      result_approval_status:
        resultApprovalStatus as ExaminerAssessmentDto["result_approval_status"],
      submitted_at: row.submitted_at?.toISOString() ?? null,
      last_edited_at: row.last_edited_at?.toISOString() ?? null,
      updated_at: row.updated_at.toISOString(),
    };
  }

  private snapshot(
    row: AssessmentRow | null,
  ): Record<string, AuditStateSnapshot> {
    if (row === null) return { status: AssessmentSubmissionStatus.PENDING };
    return {
      status: row.status,
      document_criterion_scores: this.parseStoredScores(
        row.document_criterion_scores_jsonb,
      ).map((score) => ({
        criterion_id: score.criterion_id,
        awarded_score: score.awarded_score,
        max_marks: score.max_marks,
      })),
      document_subtotal_score: normalizeDecimal4dp(
        row.document_subtotal_score.toString(),
      ),
      defence_criterion_scores: this.parseStoredScores(
        row.defence_criterion_scores_jsonb,
      ).map((score) => ({
        criterion_id: score.criterion_id,
        awarded_score: score.awarded_score,
        max_marks: score.max_marks,
      })),
      defence_subtotal_score: normalizeDecimal4dp(
        row.defence_subtotal_score.toString(),
      ),
      examiner_total_score: normalizeDecimal4dp(
        row.examiner_total_score.toString(),
      ),
      evaluated_final_submission_version_id:
        row.evaluated_final_submission_version_id,
      revision_number: row.revision_number,
    };
  }

  /**
   * Creates the assessment row when appointment initialisation did
   * not (defensive; Step 1 creates PENDING) or updates it in place.
   * Trigger exceptions are translated, never leaked as 500.
   */
  private async upsertAssessment(
    tx: Tx,
    command: WorkspaceCommandBase & { projectId: string },
    context: AssessmentContext,
    data: Record<string, unknown>,
  ): Promise<AssessmentRow> {
    try {
      if (context.existing === null) {
        return await tx.examiner_assessments.create({
          data: {
            institution_id: command.institutionId,
            project_id: command.projectId,
            examiner_appointment_id: context.appointmentId,
            examiner_user_id: command.actor.userId,
            ...data,
          } as Prisma.examiner_assessmentsUncheckedCreateInput,
          select: ASSESSMENT_SELECT,
        });
      }
      return await tx.examiner_assessments.update({
        where: { id: context.existing.id },
        data: data as Prisma.examiner_assessmentsUncheckedUpdateInput,
        select: ASSESSMENT_SELECT,
      });
    } catch (error) {
      return translateTriggerError(error);
    }
  }

  /** `PUT /examiner/projects/{id}/assessment/draft` (FR-185). */
  async saveDraft(
    command: SaveExaminerAssessmentDraftCommand,
  ): Promise<ExaminerAssessmentResult> {
    this.assertExaminerCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.loadContext(tx, command);
        const existing = context.existing;
        if (
          existing !== null &&
          existing.status !== AssessmentSubmissionStatus.PENDING &&
          existing.status !== AssessmentSubmissionStatus.DRAFT
        ) {
          throw stateConflict(
            "A submitted assessment is edited through the submit endpoint with an edit_reason (FR-189), not the draft endpoint.",
          );
        }

        const document =
          command.body.document_criterion_scores === undefined
            ? {
                scores:
                  existing === null
                    ? []
                    : this.parseStoredScores(
                        existing.document_criterion_scores_jsonb,
                      ),
                subtotal:
                  existing === null
                    ? "0.0000"
                    : normalizeDecimal4dp(
                        existing.document_subtotal_score.toString(),
                      ),
              }
            : this.validateScores(
                "document_criterion_scores",
                context.documentCriteria,
                command.body.document_criterion_scores,
              );
        const defence =
          command.body.defence_criterion_scores === undefined
            ? {
                scores:
                  existing === null
                    ? []
                    : this.parseStoredScores(
                        existing.defence_criterion_scores_jsonb,
                      ),
                subtotal:
                  existing === null
                    ? "0.0000"
                    : normalizeDecimal4dp(
                        existing.defence_subtotal_score.toString(),
                      ),
              }
            : this.validateScores(
                "defence_criterion_scores",
                context.defenceCriteria,
                command.body.defence_criterion_scores,
              );
        this.assertComponentGates(context, document.scores, defence.scores);

        const feedback =
          command.body.formal_examination_feedback === undefined
            ? (existing?.formal_examination_feedback ?? null)
            : command.body.formal_examination_feedback;
        const total = formatTenThousandths(
          parseDecimalToTenThousandths(document.subtotal) +
            parseDecimalToTenThousandths(defence.subtotal),
        );
        const now = new Date();
        const row = await this.upsertAssessment(tx, command, context, {
          document_criterion_scores_jsonb: document.scores,
          document_subtotal_score: document.subtotal,
          defence_criterion_scores_jsonb: defence.scores,
          defence_subtotal_score: defence.subtotal,
          examiner_total_score: total,
          formal_examination_feedback: feedback,
          evaluated_final_submission_version_id:
            document.scores.length > 0
              ? context.evaluatedFinalVersionId
              : (existing?.evaluated_final_submission_version_id ?? null),
          status: AssessmentSubmissionStatus.DRAFT,
          updated_at: now,
        });
        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: command.institutionId,
          programmeId: context.programmeId,
          academicSessionId: context.academicSessionId,
          projectId: command.projectId,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.EXAMINER_ASSESSMENT_DRAFT_SAVED,
          targetEntityType: "examiner_assessment",
          targetEntityId: row.id,
          previousState: this.snapshot(existing),
          resultingState: this.snapshot(row),
          isConfidentialAcademicPayload: true,
        });
        return this.toWire(
          context,
          row,
          command.projectId,
          context.resultApprovalStatus,
        );
      },
    );
  }

  /** `POST /examiner/projects/{id}/assessment/submit` (FR-187–FR-191). */
  async submit(
    command: SubmitExaminerAssessmentCommand,
  ): Promise<ExaminerAssessmentResult> {
    this.assertExaminerCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.loadContext(tx, command);
        const existing = context.existing;
        const isEdit =
          existing?.status === AssessmentSubmissionStatus.SUBMITTED;

        if (isEdit && command.body.edit_reason === null) {
          throw validationError(
            "edit_reason",
            "Editing a submitted assessment requires an edit_reason of 10–500 characters (FR-189).",
          );
        }
        if (!isEdit && command.body.edit_reason !== null) {
          throw validationError(
            "edit_reason",
            "edit_reason is only accepted when editing an already-submitted assessment (FR-189).",
          );
        }

        const document = this.validateScores(
          "document_criterion_scores",
          context.documentCriteria,
          command.body.document_criterion_scores,
        );
        const defence = this.validateScores(
          "defence_criterion_scores",
          context.defenceCriteria,
          command.body.defence_criterion_scores,
        );
        if (document.scores.length !== context.documentCriteria.length) {
          throw validationError(
            "document_criterion_scores",
            "Every document criterion must be scored before formal submission (FR-180/FR-187).",
          );
        }
        if (defence.scores.length !== context.defenceCriteria.length) {
          throw validationError(
            "defence_criterion_scores",
            "Every defence criterion must be scored before formal submission (FR-187).",
          );
        }
        this.assertComponentGates(context, document.scores, defence.scores);

        const total = formatTenThousandths(
          parseDecimalToTenThousandths(document.subtotal) +
            parseDecimalToTenThousandths(defence.subtotal),
        );
        const now = new Date();
        const wasApproved =
          context.resultApprovalStatus ===
          ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION;
        const row = await this.upsertAssessment(tx, command, context, {
          document_criterion_scores_jsonb: document.scores,
          document_subtotal_score: document.subtotal,
          defence_criterion_scores_jsonb: defence.scores,
          defence_subtotal_score: defence.subtotal,
          examiner_total_score: total,
          formal_examination_feedback:
            command.body.formal_examination_feedback,
          evaluated_final_submission_version_id:
            context.evaluatedFinalVersionId,
          status: AssessmentSubmissionStatus.SUBMITTED,
          revision_number: isEdit
            ? (existing?.revision_number ?? 1) + 1
            : (existing?.revision_number ?? 1),
          edit_reason: isEdit ? command.body.edit_reason : null,
          submitted_at: existing?.submitted_at ?? now,
          last_edited_at: isEdit ? now : (existing?.last_edited_at ?? null),
          updated_at: now,
        });

        // FR-177: first submission locks the structure; materialise
        // is_locked now (effective lock already reads submitted rows).
        await tx.assessment_structures.updateMany({
          where: {
            institution_id: command.institutionId,
            programme_id: context.programmeId,
            academic_session_id: context.academicSessionId,
            is_locked: false,
          },
          data: { is_locked: true },
        });

        // BR-NEW-03: the trigger flips APPROVED -> REAPPROVAL on
        // the assessment UPDATE; assert the same transition here so
        // the response/audit never depend on trigger visibility.
        let resultApprovalStatus = context.resultApprovalStatus;
        if (isEdit && wasApproved) {
          await tx.projects.update({
            where: { id: command.projectId },
            data: {
              result_approval_status:
                ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL,
              updated_at: now,
            },
          });
          resultApprovalStatus =
            ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL;
        }

        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: command.institutionId,
          programmeId: context.programmeId,
          academicSessionId: context.academicSessionId,
          projectId: command.projectId,
          actor: command.actor,
          actionCode: isEdit
            ? AUDIT_ACTIONS.EXAMINER_ASSESSMENT_EDITED
            : AUDIT_ACTIONS.EXAMINER_ASSESSMENT_SUBMITTED,
          targetEntityType: "examiner_assessment",
          targetEntityId: row.id,
          previousState: {
            ...this.snapshot(existing),
            result_approval_status: context.resultApprovalStatus,
          },
          resultingState: {
            ...this.snapshot(row),
            result_approval_status: resultApprovalStatus,
          },
          justificationReason: isEdit ? command.body.edit_reason : null,
          isConfidentialAcademicPayload: true,
        });

        await this.notifyCoordinators(tx, command, context, {
          action:
            isEdit && wasApproved
              ? "REAPPROVAL_REQUIRED"
              : isEdit
                ? "EDITED"
                : "SUBMITTED",
        });

        return this.toWire(
          context,
          row,
          command.projectId,
          resultApprovalStatus,
        );
      },
    );
  }

  /**
   * FR-188/FR-190 coordinator notification via outbox: summary +
   * deep link only, no scores/feedback/edit reason (FR-248).
   */
  private async notifyCoordinators(
    tx: Tx,
    command: SubmitExaminerAssessmentCommand,
    context: AssessmentContext,
    input: { action: "SUBMITTED" | "EDITED" | "REAPPROVAL_REQUIRED" },
  ): Promise<void> {
    const appointments = await tx.coordinator_appointments.findMany({
      where: {
        institution_id: command.institutionId,
        programme_id: context.programmeId,
        academic_session_id: context.academicSessionId,
        status: "ACTIVE",
      },
      select: { user_id: true },
    });
    const coordinatorIds = [...new Set(appointments.map((a) => a.user_id))];
    if (coordinatorIds.length === 0) return;

    const [institution, programme, session, users] = await Promise.all([
      tx.institutions.findFirst({
        where: { id: command.institutionId },
        select: { name: true },
      }),
      tx.programmes.findFirst({
        where: { id: context.programmeId, institution_id: command.institutionId },
        select: { name: true, code: true },
      }),
      tx.academic_sessions.findFirst({
        where: {
          id: context.academicSessionId,
          institution_id: command.institutionId,
        },
        select: { session_label: true },
      }),
      tx.users.findMany({
        where: {
          id: { in: coordinatorIds },
          institution_id: command.institutionId,
        },
        select: { id: true, full_name: true, email: true },
      }),
    ]);
    for (const user of users) {
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: command.institutionId,
          event_type: EXAMINER_ASSESSMENT_NOTIFICATION_EVENT,
          aggregate_type: "project",
          aggregate_id: command.projectId,
          payload_jsonb: {
            institution_id: command.institutionId,
            institution_name: institution?.name ?? "Clario institution",
            email: user.email,
            full_name: user.full_name,
            programme_name: programme?.name ?? "Programme",
            programme_code: programme?.code ?? "—",
            academic_session_label: session?.session_label ?? "Session",
            deep_link_path: `/coordinator/projects/${command.projectId}`,
            project_id: command.projectId,
            action: input.action,
          } satisfies Prisma.InputJsonObject,
        },
      });
    }
  }
}
