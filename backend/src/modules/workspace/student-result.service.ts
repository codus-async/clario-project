import {
  AcademicOutcome,
  ProjectLifecycleStatus,
  ResultApprovalStatus,
  RoleCode,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { loadProjectAccess } from "../coordinator/project-access.js";
import type { AssessmentStructureService } from "./assessment-structure.service.js";
import type { AssessmentStructureWire } from "./assessment-structure.types.js";
import { evaluateCompletionConditions } from "./completion-conditions.js";
import {
  loadProjectAssessmentData,
  sheetCriterionScores,
  type ProjectAssessmentData,
} from "./consolidation-engine.js";
import type { WorkspaceDependencies } from "./document.service.js";
import { normalizeDecimal4dp } from "./late-penalty-calculation.js";
import type {
  StudentCompletionStatusResult,
  StudentResultBreakdownResult,
  StudentResultCommand,
} from "./student-result.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Student published breakdown + completion status (F-61/F-62,
 * FR-213–FR-218, decisions 18/19), Slice 6 Step 7.
 *
 * Own result only (SEC-11/FR-121): the session student is resolved
 * through `loadProjectAccess`; the serializer reads only their
 * registration's consolidated row and supervisor sheet. Group
 * members share the examiner components but never see another
 * member's supervisor score/feedback or final result (FR-214).
 * Examiner sheets are anonymised "Examiner 1/2" in appointment
 * order with no examiner id/name anywhere in the payload
 * (decision 18); the supervisor is named.
 *
 * Unpublished semantics (FR-212/FR-215): an own-but-unpublished
 * breakdown is 403 RESULT_NOT_PUBLISHED — the owner already knows
 * the project exists, and no score/grade/feedback field is
 * present. Non-members get the standard scope denial and
 * cross-tenant ids the indistinguishable 404. Completion status
 * is readable before publication (the checklist is the point,
 * FR-216) but carries no scores — only outcome/grade once
 * published. Reads stay open in CLOSED sessions / archived
 * programmes (decision 20 carve-out is write-side).
 */
export class StudentResultService {
  private readonly deps: WorkspaceDependencies;
  private readonly structureService: AssessmentStructureService;

  constructor(options: {
    dependencies: WorkspaceDependencies;
    assessmentStructureService: AssessmentStructureService;
  }) {
    this.deps = options.dependencies;
    this.structureService = options.assessmentStructureService;
  }

  private assertStudent(command: StudentResultCommand): void {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      command.actor.activeRole !== RoleCode.STUDENT
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Result breakdown and completion status require an active STUDENT role on your own project (SEC-11).",
      );
    }
  }

  private async loadOwnProject(
    tx: Tx,
    command: StudentResultCommand,
  ): Promise<{
    data: ProjectAssessmentData;
    studentRegistrationId: string;
  }> {
    const access = await loadProjectAccess(tx, {
      institutionId: command.institutionId,
      projectId: command.projectId,
      userId: command.actor.userId,
      activeRole: command.actor.activeRole,
    });
    if (access.studentRegistrationId === null) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Result breakdown and completion status require an active STUDENT role on your own project (SEC-11).",
      );
    }
    const loaded = await loadProjectAssessmentData(tx, {
      institutionId: command.institutionId,
      projectIds: [command.projectId],
      includePenalties: false,
    });
    const data = loaded.get(command.projectId);
    if (data === undefined) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
    }
    return { data, studentRegistrationId: access.studentRegistrationId };
  }

  /** `GET /student/projects/{id}/result-breakdown` (FR-213). */
  async resultBreakdown(
    command: StudentResultCommand,
  ): Promise<StudentResultBreakdownResult> {
    this.assertStudent(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const { data, studentRegistrationId } = await this.loadOwnProject(
          tx,
          command,
        );
        const own = data.students.find(
          (s) => s.studentRegistrationId === studentRegistrationId,
        );
        const result = data.results.find(
          (row) => row.student_registration_id === studentRegistrationId,
        );
        const published =
          data.resultApprovalStatus === ResultApprovalStatus.PUBLISHED &&
          result !== undefined &&
          result.is_published &&
          data.publishedAt !== null;
        if (!published || own === undefined || result === undefined) {
          throw new AppError(
            ERROR_CODES.RESULT_NOT_PUBLISHED,
            "Your result has not been published yet (FR-215).",
          );
        }
        const [programme, session] = await Promise.all([
          tx.programmes.findFirst({
            where: { id: data.programmeId, institution_id: data.institutionId },
            select: { name: true, code: true },
          }),
          tx.academic_sessions.findFirst({
            where: {
              id: data.academicSessionId,
              institution_id: data.institutionId,
            },
            select: { session_label: true, status: true },
          }),
        ]);
        const structure = await this.structureService.getFullStructure(tx, {
          institutionId: data.institutionId,
          programmeId: data.programmeId,
          programmeName: programme?.name ?? "Programme",
          programmeCode: programme?.code ?? "—",
          academicSessionId: data.academicSessionId,
          academicSessionLabel: session?.session_label ?? "Session",
          academicSessionStatus: (session?.status ??
            "ACTIVE") as AssessmentStructureWire["academic_session_status"],
        });
        const evaluation = await evaluateCompletionConditions(tx, {
          institutionId: data.institutionId,
          programmeId: data.programmeId,
          academicSessionId: data.academicSessionId,
          projectId: data.projectId,
          approvedTopicTitle: data.approvedTopicTitle,
          assessmentsCompleted: data.isComplete,
          resultPublished: true,
          academicOutcome: result.academic_outcome,
        });
        return {
          project_id: data.projectId,
          project_type:
            data.projectType as StudentResultBreakdownResult["project_type"],
          group_id: data.groupId,
          group_code: data.groupCode,
          approved_topic_title: data.approvedTopicTitle,
          student_registration_id: studentRegistrationId,
          student_user_id: command.actor.userId,
          matriculation_number: own.matriculationNumber,
          lifecycle_status:
            data.lifecycleStatus as StudentResultBreakdownResult["lifecycle_status"],
          result_approval_status:
            data.resultApprovalStatus as StudentResultBreakdownResult["result_approval_status"],
          published_at: (data.publishedAt as Date).toISOString(),
          supervisor: {
            supervisor_user_id: own.supervisorUserId,
            supervisor_full_name: own.supervisorFullName,
            score: normalizeDecimal4dp(
              result.individual_supervisor_score.toString(),
            ),
            max_marks: structure.supervisor_max_marks,
            criterion_scores: sheetCriterionScores(
              own.supervisorCriterionScores,
              "supervisor",
            ),
            qualitative_feedback: own.supervisorFeedback,
          },
          examiners: data.examiners.map((examiner, index) => ({
            label: `Examiner ${String(index + 1)}`,
            document_score: examiner.documentSubtotalScore ?? "0.0000",
            document_max_marks: structure.examiner_document_max_marks,
            document_criterion_scores: sheetCriterionScores(
              examiner.documentCriterionScores,
              "examiner document",
            ),
            defence_score: examiner.defenceSubtotalScore ?? "0.0000",
            defence_max_marks: structure.examiner_defence_max_marks,
            defence_criterion_scores: sheetCriterionScores(
              examiner.defenceCriterionScores,
              "examiner defence",
            ),
            total_score: examiner.examinerTotalScore ?? "0.0000",
            formal_examination_feedback: examiner.formalFeedback,
          })),
          consolidated: {
            examiner_document_score: normalizeDecimal4dp(
              result.consolidated_examiner_doc_score.toString(),
            ),
            examiner_document_max_marks:
              structure.examiner_document_max_marks,
            examiner_defence_score: normalizeDecimal4dp(
              result.consolidated_examiner_defence_score.toString(),
            ),
            examiner_defence_max_marks: structure.examiner_defence_max_marks,
            examiner_total_score: normalizeDecimal4dp(
              result.consolidated_examiner_total_score.toString(),
            ),
            consolidation_method:
              result.consolidation_method_used as StudentResultBreakdownResult["consolidated"]["consolidation_method"],
            individual_supervisor_score: normalizeDecimal4dp(
              result.individual_supervisor_score.toString(),
            ),
            gross_score: normalizeDecimal4dp(result.gross_score.toString()),
            effective_late_penalty: normalizeDecimal4dp(
              result.effective_late_penalty.toString(),
            ),
            net_unrounded_score: normalizeDecimal4dp(
              result.net_unrounded_score.toString(),
            ),
            final_rounded_score: Number(
              result.final_rounded_score.toString(),
            ).toFixed(2),
            total_max_marks: structure.total_max_marks,
            pass_mark_threshold: structure.pass_mark_threshold,
            letter_grade: result.letter_grade,
            academic_outcome: result.academic_outcome as AcademicOutcome,
          },
          completion: {
            conditions: evaluation.conditions,
            all_conditions_met: evaluation.allConditionsMet,
            status: evaluation.isTerminallyCompleted
              ? "COMPLETED"
              : "IN_PROGRESS",
            is_completed: evaluation.isTerminallyCompleted,
          },
        };
      },
    );
  }

  /** `GET /student/projects/{id}/completion-status` (FR-216). */
  async completionStatus(
    command: StudentResultCommand,
  ): Promise<StudentCompletionStatusResult> {
    this.assertStudent(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const { data, studentRegistrationId } = await this.loadOwnProject(
          tx,
          command,
        );
        const result = data.results.find(
          (row) => row.student_registration_id === studentRegistrationId,
        );
        const published =
          data.resultApprovalStatus === ResultApprovalStatus.PUBLISHED &&
          result !== undefined &&
          result.is_published;
        const evaluation = await evaluateCompletionConditions(tx, {
          institutionId: data.institutionId,
          programmeId: data.programmeId,
          academicSessionId: data.academicSessionId,
          projectId: data.projectId,
          approvedTopicTitle: data.approvedTopicTitle,
          // Condition 4 for this student: complete set + own
          // consolidated row (FR-216 item 4).
          assessmentsCompleted: data.isComplete && result !== undefined,
          resultPublished: published,
          academicOutcome: published ? (result?.academic_outcome ?? null) : null,
        });
        const isCompleted =
          evaluation.isTerminallyCompleted ||
          data.lifecycleStatus === ProjectLifecycleStatus.COMPLETED;
        return {
          project_id: data.projectId,
          student_registration_id: studentRegistrationId,
          student_user_id: command.actor.userId,
          lifecycle_status:
            data.lifecycleStatus as StudentCompletionStatusResult["lifecycle_status"],
          result_approval_status:
            data.resultApprovalStatus as StudentCompletionStatusResult["result_approval_status"],
          conditions: evaluation.conditions,
          all_conditions_met: evaluation.allConditionsMet,
          status: isCompleted ? "COMPLETED" : "IN_PROGRESS",
          is_completed: isCompleted,
          // Outcome/grade only once published (FR-212).
          academic_outcome: published
            ? ((result?.academic_outcome as AcademicOutcome | undefined) ??
              null)
            : null,
          letter_grade: published ? (result?.letter_grade ?? null) : null,
          published_at: published
            ? (data.publishedAt?.toISOString() ?? null)
            : null,
        };
      },
    );
  }
}
