import {
  AcademicOutcome,
  ASSESSMENT_STRUCTURE_DEFAULTS,
  ConsolidationMethod,
  RoleCode,
  RoundingMode,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import {
  assertCoordinatorCommand,
  assertExaminationScopeWritable,
  loadCoordinatorScope,
} from "../coordinator/coordinator-scope.js";
import type { CoordinatorScope } from "../coordinator/coordinator.types.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import {
  storedCriteriaSchema,
  storedGradeBandsSchema,
  type AssessmentCriterionBody,
  type GradeScaleBandBody,
} from "./assessment-structure.schemas.js";
import type {
  AssessmentStructureWire,
  ExaminerAssessmentStructureWire,
  SupervisorAssessmentStructureWire,
  GetAssessmentStructureCommand,
  UpdateAssessmentStructureCommand,
} from "./assessment-structure.types.js";
import type { WorkspaceDependencies } from "./document.service.js";
import { criterionScoresConform } from "./assessment-common.js";
import { storedCriterionScoresSchema } from "./assessment.schemas.js";
import {
  formatTenThousandths,
  normalizeDecimal4dp,
  parseDecimalToTenThousandths,
} from "./late-penalty-calculation.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Assessment structure configuration (F-51, FR-172–FR-177, BR-18/
 * BR-19), Slice 6 Step 0. One row per Programme+Session, resolved
 * from the coordinator appointment only (BR-03); unconfigured scopes
 * read back the approved defaults (`is_configured=false`: 30/40/30 =
 * 100, pass 45, one criterion per component, default bands) so the
 * configuration screen opens on a valid structure (AC-F51-01). PUT
 * is full replacement like the late-penalty policy; an identical PUT
 * against an existing row is a no-op (no audit, no timestamp change).
 *
 * Locking (FR-177, decision 3): once any supervisor or examiner
 * assessment in scope is formally submitted (SUBMITTED or
 * PUBLISHED_LOCKED), the structure is immutable — `is_locked` is
 * materialised on the row when first observed, GET reports the
 * effective lock even before materialisation, and a differing PUT
 * is rejected 409 ASSESSMENT_STRUCTURE_LOCKED (AC-F51-03). Before
 * any submission, edits are allowed; examiner (Step 4) and
 * supervisor (Step 5) drafts scored against changed criteria are
 * invalidated in the PUT transaction (decision 3). An identical PUT while locked stays a
 * no-op success.
 *
 * CLOSED sessions stay writable under the narrow examination/
 * results carve-out (decision 20); archived programmes still block.
 * Audit previous/resulting config in-transaction; no outbox (config,
 * not an academic event). IA/PA are PEP-denied on the confidential
 * prefix and denied again here by role/scope.
 */

interface StructureRow {
  id: string;
  total_max_marks: { toString(): string };
  supervisor_max_marks: { toString(): string };
  examiner_document_max_marks: { toString(): string };
  examiner_defence_max_marks: { toString(): string };
  pass_mark_threshold: { toString(): string };
  examiner_consolidation_method: string;
  final_rounding_mode: string;
  supervisor_criteria_jsonb: unknown;
  examiner_document_criteria_jsonb: unknown;
  examiner_defence_criteria_jsonb: unknown;
  grade_scale_bands_jsonb: unknown;
  supervisor_assessment_due_utc: Date | null;
  is_locked: boolean;
  updated_by_coordinator_id: string;
  updated_at: Date;
}

const STRUCTURE_SELECT = {
  id: true,
  total_max_marks: true,
  supervisor_max_marks: true,
  examiner_document_max_marks: true,
  examiner_defence_max_marks: true,
  pass_mark_threshold: true,
  examiner_consolidation_method: true,
  final_rounding_mode: true,
  supervisor_criteria_jsonb: true,
  examiner_document_criteria_jsonb: true,
  examiner_defence_criteria_jsonb: true,
  grade_scale_bands_jsonb: true,
  supervisor_assessment_due_utc: true,
  is_locked: true,
  updated_by_coordinator_id: true,
  updated_at: true,
} as const;

function defaultCriterion(
  criterionId: string,
  title: string,
  maxMarks: string,
): AssessmentCriterionBody[] {
  return [
    {
      criterion_id: criterionId,
      title,
      description: null,
      max_marks: maxMarks,
      sequence_order: 1,
    },
  ];
}

const DEFAULT_BANDS: GradeScaleBandBody[] = [
  { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: AcademicOutcome.FAIL },
  { letter_grade: "D", min_score: "45.0000", max_score: "50.0000", outcome: AcademicOutcome.PASS },
  { letter_grade: "C", min_score: "50.0000", max_score: "60.0000", outcome: AcademicOutcome.PASS },
  { letter_grade: "B", min_score: "60.0000", max_score: "70.0000", outcome: AcademicOutcome.PASS },
  { letter_grade: "A", min_score: "70.0000", max_score: "100.0000", outcome: AcademicOutcome.PASS },
];

export class AssessmentStructureService {
  // Narrowed to the two ports actually used so the coordinator
  // module (F-57/F-58) can construct it from its own dependencies.
  private readonly deps: Pick<
    WorkspaceDependencies,
    "runInTenantTransaction" | "auditWriter"
  >;

  constructor(options: {
    dependencies: Pick<
      WorkspaceDependencies,
      "runInTenantTransaction" | "auditWriter"
    >;
  }) {
    this.deps = options.dependencies;
  }

  private assertCoordinatorCommand(command: WorkspaceCommandBase): string {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      command.actor.activeRole !== RoleCode.PROJECT_COORDINATOR ||
      command.appointmentId === null
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Assessment-structure routes require an active PROJECT_COORDINATOR role bound to one appointment (BR-03).",
      );
    }
    assertCoordinatorCommand({
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      tenantContext: command.tenantContext,
    });
    return command.appointmentId;
  }

  private async loadScope(
    tx: Tx,
    command: WorkspaceCommandBase,
    appointmentId: string,
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async findStructure(
    tx: Tx,
    scope: CoordinatorScope,
  ): Promise<StructureRow | null> {
    return tx.assessment_structures.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: STRUCTURE_SELECT,
    });
  }

  /** FR-177: any formally submitted assessment in scope locks the structure. */
  private async hasSubmittedAssessment(
    tx: Tx,
    scope: {
      institutionId: string;
      programmeId: string;
      academicSessionId: string;
    },
  ): Promise<boolean> {
    const projectScope = {
      programme_id: scope.programmeId,
      academic_session_id: scope.academicSessionId,
    };
    const examiner = await tx.examiner_assessments.findFirst({
      where: {
        institution_id: scope.institutionId,
        status: { in: ["SUBMITTED", "PUBLISHED_LOCKED"] },
        projects: projectScope,
      },
      select: { id: true },
    });
    if (examiner !== null) return true;
    const supervisor = await tx.supervisor_assessments.findFirst({
      where: {
        institution_id: scope.institutionId,
        status: { in: ["SUBMITTED", "PUBLISHED_LOCKED"] },
        projects: projectScope,
      },
      select: { id: true },
    });
    return supervisor !== null;
  }

  private parseCriteria(value: unknown): AssessmentCriterionBody[] {
    const parsed = storedCriteriaSchema.safeParse(value);
    if (!parsed.success) {
      // JSONB has no DB integrity; a row this service did not write
      // fails closed rather than serialising an unvalidated rubric.
      throw new AppError(
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "The stored assessment structure is invalid and cannot be read.",
      );
    }
    return parsed.data;
  }

  private parseBands(value: unknown): GradeScaleBandBody[] {
    const parsed = storedGradeBandsSchema.safeParse(value);
    if (!parsed.success) {
      throw new AppError(
        ERROR_CODES.SERVICE_UNAVAILABLE,
        "The stored assessment structure is invalid and cannot be read.",
      );
    }
    return parsed.data;
  }

  private structureWire(
    scope: {
      programmeId: string;
      programmeName: string;
      programmeCode: string;
      academicSessionId: string;
      academicSessionLabel: string;
      academicSessionStatus: CoordinatorScope["academicSessionStatus"];
    },
    row: StructureRow | null,
    effectivelyLocked: boolean,
  ): AssessmentStructureWire {
    const defaults = ASSESSMENT_STRUCTURE_DEFAULTS;
    return {
      id: row?.id ?? null,
      programme_id: scope.programmeId,
      programme_name: scope.programmeName,
      programme_code: scope.programmeCode,
      academic_session_id: scope.academicSessionId,
      academic_session_label: scope.academicSessionLabel,
      academic_session_status: scope.academicSessionStatus,
      is_configured: row !== null,
      is_locked: effectivelyLocked,
      total_max_marks:
        row === null
          ? defaults.totalMaxMarks
          : normalizeDecimal4dp(row.total_max_marks.toString()),
      supervisor_max_marks:
        row === null
          ? defaults.supervisorMaxMarks
          : normalizeDecimal4dp(row.supervisor_max_marks.toString()),
      examiner_document_max_marks:
        row === null
          ? defaults.examinerDocumentMaxMarks
          : normalizeDecimal4dp(row.examiner_document_max_marks.toString()),
      examiner_defence_max_marks:
        row === null
          ? defaults.examinerDefenceMaxMarks
          : normalizeDecimal4dp(row.examiner_defence_max_marks.toString()),
      pass_mark_threshold:
        row === null
          ? defaults.passMarkThreshold
          : normalizeDecimal4dp(row.pass_mark_threshold.toString()),
      examiner_consolidation_method: (row?.examiner_consolidation_method ??
        defaults.examinerConsolidationMethod) as ConsolidationMethod,
      final_rounding_mode: (row?.final_rounding_mode ??
        defaults.finalRoundingMode) as RoundingMode,
      supervisor_criteria:
        row === null
          ? defaultCriterion(
              "supervisor-performance",
              "Supervisor performance",
              defaults.supervisorMaxMarks,
            )
          : this.parseCriteria(row.supervisor_criteria_jsonb),
      examiner_document_criteria:
        row === null
          ? defaultCriterion(
              "examiner-document",
              "Examiner document assessment",
              defaults.examinerDocumentMaxMarks,
            )
          : this.parseCriteria(row.examiner_document_criteria_jsonb),
      examiner_defence_criteria:
        row === null
          ? defaultCriterion(
              "examiner-defence",
              "Examiner defence assessment",
              defaults.examinerDefenceMaxMarks,
            )
          : this.parseCriteria(row.examiner_defence_criteria_jsonb),
      grade_scale_bands:
        row === null ? DEFAULT_BANDS : this.parseBands(row.grade_scale_bands_jsonb),
      supervisor_assessment_due_utc:
        row?.supervisor_assessment_due_utc?.toISOString() ?? null,
      updated_by_coordinator_id: row?.updated_by_coordinator_id ?? null,
      updated_at_utc: row?.updated_at.toISOString() ?? null,
    };
  }

  private snapshot(wire: AssessmentStructureWire) {
    return {
      is_configured: wire.is_configured,
      is_locked: wire.is_locked,
      total_max_marks: wire.total_max_marks,
      supervisor_max_marks: wire.supervisor_max_marks,
      examiner_document_max_marks: wire.examiner_document_max_marks,
      examiner_defence_max_marks: wire.examiner_defence_max_marks,
      pass_mark_threshold: wire.pass_mark_threshold,
      examiner_consolidation_method: wire.examiner_consolidation_method,
      final_rounding_mode: wire.final_rounding_mode,
      supervisor_criteria: wire.supervisor_criteria,
      examiner_document_criteria: wire.examiner_document_criteria,
      examiner_defence_criteria: wire.examiner_defence_criteria,
      grade_scale_bands: wire.grade_scale_bands,
      supervisor_assessment_due_utc: wire.supervisor_assessment_due_utc,
    };
  }

  /**
   * F-50 examiner rubric subset for one Programme+Session, read
   * inside the caller's tenant transaction (the examiner package
   * service has already authorised the ACTIVE appointment).
   * Unconfigured scopes read the approved defaults, exactly like
   * the coordinator surface; supervisor criteria/maxima are never
   * included (BR-17 blindness).
   */
  async getExaminerStructure(
    tx: Tx,
    scope: {
      institutionId: string;
      programmeId: string;
      academicSessionId: string;
    },
  ): Promise<ExaminerAssessmentStructureWire> {
    const row = await tx.assessment_structures.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: STRUCTURE_SELECT,
    });
    const locked =
      (row?.is_locked ?? false) ||
      (await this.hasSubmittedAssessment(tx, scope));
    const defaults = ASSESSMENT_STRUCTURE_DEFAULTS;
    return {
      is_configured: row !== null,
      is_locked: locked,
      total_max_marks:
        row === null
          ? defaults.totalMaxMarks
          : normalizeDecimal4dp(row.total_max_marks.toString()),
      examiner_document_max_marks:
        row === null
          ? defaults.examinerDocumentMaxMarks
          : normalizeDecimal4dp(row.examiner_document_max_marks.toString()),
      examiner_defence_max_marks:
        row === null
          ? defaults.examinerDefenceMaxMarks
          : normalizeDecimal4dp(row.examiner_defence_max_marks.toString()),
      pass_mark_threshold:
        row === null
          ? defaults.passMarkThreshold
          : normalizeDecimal4dp(row.pass_mark_threshold.toString()),
      examiner_document_criteria:
        row === null
          ? defaultCriterion(
              "examiner-document",
              "Examiner document assessment",
              defaults.examinerDocumentMaxMarks,
            )
          : this.parseCriteria(row.examiner_document_criteria_jsonb),
      examiner_defence_criteria:
        row === null
          ? defaultCriterion(
              "examiner-defence",
              "Examiner defence assessment",
              defaults.examinerDefenceMaxMarks,
            )
          : this.parseCriteria(row.examiner_defence_criteria_jsonb),
      grade_scale_bands:
        row === null
          ? DEFAULT_BANDS
          : this.parseBands(row.grade_scale_bands_jsonb),
    };
  }

  /**
   * F-56 supervisor rubric subset for one Programme+Session, read
   * inside the caller's tenant transaction (the supervisor
   * assessment service has already authorised the ACTIVE
   * supervision history). Unconfigured scopes read the approved
   * defaults; examiner criteria/maxima are never included
   * (BR-17 blindness). The optional due date (OD-07/FR-198) is
   * carried for overdue flagging, never as a hard block.
   */
  async getSupervisorStructure(
    tx: Tx,
    scope: {
      institutionId: string;
      programmeId: string;
      academicSessionId: string;
    },
  ): Promise<SupervisorAssessmentStructureWire> {
    const row = await tx.assessment_structures.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: STRUCTURE_SELECT,
    });
    const locked =
      (row?.is_locked ?? false) ||
      (await this.hasSubmittedAssessment(tx, scope));
    const defaults = ASSESSMENT_STRUCTURE_DEFAULTS;
    return {
      is_configured: row !== null,
      is_locked: locked,
      supervisor_max_marks:
        row === null
          ? defaults.supervisorMaxMarks
          : normalizeDecimal4dp(row.supervisor_max_marks.toString()),
      supervisor_criteria:
        row === null
          ? defaultCriterion(
              "supervisor-performance",
              "Supervisor performance",
              defaults.supervisorMaxMarks,
            )
          : this.parseCriteria(row.supervisor_criteria_jsonb),
      supervisor_assessment_due_utc:
        row?.supervisor_assessment_due_utc?.toISOString() ?? null,
    };
  }

  /**
   * F-57/F-58 full structure for one Programme+Session, read inside
   * the caller's tenant transaction (the monitoring/consolidation
   * service has already authorised the coordinator scope, or an
   * assessment submit hook is consolidating in-transaction).
   * Unconfigured scopes read the approved defaults, exactly like
   * the coordinator surface.
   */
  async getFullStructure(
    tx: Tx,
    scope: {
      institutionId: string;
      programmeId: string;
      programmeName: string;
      programmeCode: string;
      academicSessionId: string;
      academicSessionLabel: string;
      academicSessionStatus: CoordinatorScope["academicSessionStatus"];
    },
  ): Promise<AssessmentStructureWire> {
    const row = await tx.assessment_structures.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: STRUCTURE_SELECT,
    });
    const locked =
      (row?.is_locked ?? false) ||
      (await this.hasSubmittedAssessment(tx, scope));
    return this.structureWire(scope, row, locked);
  }

  /** `GET /coordinator/assessment-structure` (FR-172). */
  async getStructure(
    command: GetAssessmentStructureCommand,
  ): Promise<AssessmentStructureWire> {
    const appointmentId = this.assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command, appointmentId);
        const row = await this.findStructure(tx, scope);
        const locked =
          (row?.is_locked ?? false) ||
          (await this.hasSubmittedAssessment(tx, scope));
        return this.structureWire(scope, row, locked);
      },
    );
  }

  /**
   * `PUT /coordinator/assessment-structure` (FR-172): full
   * replacement, one row per scope. Locked structures (FR-177)
   * reject differing replacements; the lock is materialised in its
   * own transaction first so the rejection cannot roll it back.
   */
  async updateStructure(
    command: UpdateAssessmentStructureCommand,
  ): Promise<AssessmentStructureWire> {
    const appointmentId = this.assertCoordinatorCommand(command);
    const body = command.body;
    const dueUtc =
      body.supervisor_assessment_due_utc === null
        ? null
        : new Date(body.supervisor_assessment_due_utc).toISOString();
    const next = {
      total_max_marks: normalizeDecimal4dp(body.total_max_marks),
      supervisor_max_marks: normalizeDecimal4dp(body.supervisor_max_marks),
      examiner_document_max_marks: normalizeDecimal4dp(
        body.examiner_document_max_marks,
      ),
      examiner_defence_max_marks: normalizeDecimal4dp(
        body.examiner_defence_max_marks,
      ),
      pass_mark_threshold: normalizeDecimal4dp(body.pass_mark_threshold),
      examiner_consolidation_method: body.examiner_consolidation_method,
      final_rounding_mode: body.final_rounding_mode,
      supervisor_criteria: body.supervisor_criteria,
      examiner_document_criteria: body.examiner_document_criteria,
      examiner_defence_criteria: body.examiner_defence_criteria,
      grade_scale_bands: body.grade_scale_bands,
      supervisor_assessment_due_utc: dueUtc,
    };

    // Materialise is_locked first, in its own transaction, so a
    // locked rejection below cannot roll the flag back (FR-177).
    await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command, appointmentId);
        const existing = await this.findStructure(tx, scope);
        if (
          existing !== null &&
          !existing.is_locked &&
          (await this.hasSubmittedAssessment(tx, scope))
        ) {
          await tx.assessment_structures.update({
            where: { id: existing.id },
            data: { is_locked: true },
          });
        }
      },
    );

    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command, appointmentId);
        // Decision 20 carve-out: CLOSED writable, archived blocked.
        assertExaminationScopeWritable(scope);
        const existing = await this.findStructure(tx, scope);
        const submitted = await this.hasSubmittedAssessment(tx, scope);
        const locked = submitted || (existing?.is_locked ?? false);
        const previous = this.structureWire(scope, existing, locked);

        const identical =
          existing !== null &&
          JSON.stringify(this.snapshot(previous)) ===
            JSON.stringify({
              is_configured: true,
              is_locked: locked,
              ...next,
            });
        if (identical) {
          return previous;
        }
        // Submitted against unconfigured defaults: only a PUT
        // identical to those defaults may create the (locked) row.
        const identicalToDefaults =
          existing === null &&
          JSON.stringify({
            ...this.snapshot(previous),
            is_configured: true,
            is_locked: locked,
          }) ===
            JSON.stringify({
              is_configured: true,
              is_locked: locked,
              ...next,
            });
        if (locked && !identicalToDefaults) {
          throw new AppError(
            ERROR_CODES.ASSESSMENT_STRUCTURE_LOCKED,
            "Assessments have been submitted against this structure; it is locked against modification (FR-177).",
          );
        }

        const now = new Date();
        const data = {
          total_max_marks: next.total_max_marks,
          supervisor_max_marks: next.supervisor_max_marks,
          examiner_document_max_marks: next.examiner_document_max_marks,
          examiner_defence_max_marks: next.examiner_defence_max_marks,
          pass_mark_threshold: next.pass_mark_threshold,
          examiner_consolidation_method: next.examiner_consolidation_method,
          final_rounding_mode: next.final_rounding_mode,
          supervisor_criteria_jsonb: next.supervisor_criteria,
          examiner_document_criteria_jsonb: next.examiner_document_criteria,
          examiner_defence_criteria_jsonb: next.examiner_defence_criteria,
          grade_scale_bands_jsonb: next.grade_scale_bands,
          supervisor_assessment_due_utc:
            dueUtc === null ? null : new Date(dueUtc),
          is_locked: locked,
          updated_by_coordinator_id: command.actor.userId,
          updated_at: now,
        };
        const row =
          existing === null
            ? await tx.assessment_structures.create({
                data: {
                  institution_id: scope.institutionId,
                  programme_id: scope.programmeId,
                  academic_session_id: scope.academicSessionId,
                  ...data,
                },
                select: STRUCTURE_SELECT,
              })
            : await tx.assessment_structures.update({
                where: { id: existing.id },
                data,
                select: STRUCTURE_SELECT,
              });
        const resulting = this.structureWire(scope, row, locked);
        const invalidatedDraftCount = locked
          ? 0
          : await this.invalidateExaminerDrafts(tx, scope, next);
        const invalidatedSupervisorDraftCount = locked
          ? 0
          : await this.invalidateSupervisorDrafts(tx, scope, next);
        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: scope.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.ASSESSMENT_STRUCTURE_UPDATED,
          targetEntityType: "assessment_structure",
          targetEntityId: row.id,
          previousState: this.snapshot(previous),
          resultingState: {
            ...this.snapshot(resulting),
            invalidated_examiner_draft_count: invalidatedDraftCount,
            invalidated_supervisor_draft_count:
              invalidatedSupervisorDraftCount,
          },
          isConfidentialAcademicPayload: true,
        });
        return resulting;
      },
    );
  }

  /**
   * Decision 3 (Step 4): a pre-submission structure edit invalidates
   * examiner drafts scored against changed criteria. A component
   * whose stored scores reference a removed criterion or exceed a
   * lowered criterion max is cleared (scores + subtotal); the other
   * component, formal feedback and the evaluated-version pin (while
   * document scores remain) survive. Status falls back to PENDING
   * when nothing scored remains. Published projects are excluded
   * (BR-21 trigger); submitted assessments cannot exist here
   * because submission locks the structure.
   */
  private async invalidateExaminerDrafts(
    tx: Tx,
    scope: CoordinatorScope,
    next: {
      examiner_document_criteria: AssessmentCriterionBody[];
      examiner_defence_criteria: AssessmentCriterionBody[];
    },
  ): Promise<number> {
    const drafts = await tx.examiner_assessments.findMany({
      where: {
        institution_id: scope.institutionId,
        status: { in: ["PENDING", "DRAFT"] },
        projects: {
          programme_id: scope.programmeId,
          academic_session_id: scope.academicSessionId,
          result_approval_status: { not: "PUBLISHED" },
        },
      },
      select: {
        id: true,
        document_criterion_scores_jsonb: true,
        document_subtotal_score: true,
        defence_criterion_scores_jsonb: true,
        defence_subtotal_score: true,
        formal_examination_feedback: true,
      },
    });
    const conforms = criterionScoresConform;
    let invalidated = 0;
    for (const draft of drafts) {
      const documentOk = conforms(
        draft.document_criterion_scores_jsonb,
        next.examiner_document_criteria,
      );
      const defenceOk = conforms(
        draft.defence_criterion_scores_jsonb,
        next.examiner_defence_criteria,
      );
      if (documentOk && defenceOk) continue;
      const documentSubtotal = documentOk
        ? normalizeDecimal4dp(draft.document_subtotal_score.toString())
        : "0.0000";
      const defenceSubtotal = defenceOk
        ? normalizeDecimal4dp(draft.defence_subtotal_score.toString())
        : "0.0000";
      const documentScores = documentOk
        ? storedCriterionScoresSchema.parse(
            draft.document_criterion_scores_jsonb,
          )
        : [];
      const defenceScores = defenceOk
        ? storedCriterionScoresSchema.parse(
            draft.defence_criterion_scores_jsonb,
          )
        : [];
      await tx.examiner_assessments.update({
        where: { id: draft.id },
        data: {
          document_criterion_scores_jsonb: documentScores,
          document_subtotal_score: documentSubtotal,
          defence_criterion_scores_jsonb: defenceScores,
          defence_subtotal_score: defenceSubtotal,
          examiner_total_score: formatTenThousandths(
            parseDecimalToTenThousandths(documentSubtotal) +
              parseDecimalToTenThousandths(defenceSubtotal),
          ),
          ...(documentScores.length === 0
            ? { evaluated_final_submission_version_id: null }
            : {}),
          status:
            documentScores.length === 0 &&
            defenceScores.length === 0 &&
            draft.formal_examination_feedback === null
              ? "PENDING"
              : "DRAFT",
          updated_at: new Date(),
        },
      });
      invalidated += 1;
    }
    return invalidated;
  }
  /**
   * Decision 3 (Step 5): a pre-submission structure edit also
   * invalidates supervisor drafts scored against changed
   * criteria — the Step 4 examiner rule applied per student
   * sheet (F-39). A sheet whose stored scores reference a removed
   * criterion or exceed a lowered criterion max is cleared
   * (scores + total); qualitative feedback survives. Status falls
   * back to PENDING when nothing scored remains. Published
   * projects are excluded (BR-21 trigger); submitted assessments
   * cannot exist here because submission locks the structure.
   */
  private async invalidateSupervisorDrafts(
    tx: Tx,
    scope: CoordinatorScope,
    next: { supervisor_criteria: AssessmentCriterionBody[] },
  ): Promise<number> {
    const drafts = await tx.supervisor_assessments.findMany({
      where: {
        institution_id: scope.institutionId,
        status: { in: ["PENDING", "DRAFT"] },
        projects: {
          programme_id: scope.programmeId,
          academic_session_id: scope.academicSessionId,
          result_approval_status: { not: "PUBLISHED" },
        },
      },
      select: {
        id: true,
        criterion_scores_jsonb: true,
        qualitative_feedback: true,
      },
    });
    let invalidated = 0;
    for (const draft of drafts) {
      if (
        criterionScoresConform(
          draft.criterion_scores_jsonb,
          next.supervisor_criteria,
        )
      ) {
        continue;
      }
      await tx.supervisor_assessments.update({
        where: { id: draft.id },
        data: {
          criterion_scores_jsonb: [],
          supervisor_total_score: "0.0000",
          status:
            draft.qualitative_feedback === null ? "PENDING" : "DRAFT",
          updated_at: new Date(),
        },
      });
      invalidated += 1;
    }
    return invalidated;
  }
}
