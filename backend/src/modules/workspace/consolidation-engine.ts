import {
  AssessmentSubmissionStatus,
  ConsolidationMethod,
  ProjectLifecycleStatus,
  ProjectType,
  ResultApprovalStatus,
  type AssessmentReadinessStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
  type appendAuditRecord,
} from "../../infrastructure/audit/audit-writer.js";
import { RESULT_CONSOLIDATION_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import type { CoordinatorActor } from "../coordinator/coordinator.types.js";
import { parseStoredCriterionScores } from "./assessment-common.js";
import type { AssessmentStructureService } from "./assessment-structure.service.js";
import type { AssessmentStructureWire } from "./assessment-structure.types.js";
import { calculateConsolidation } from "./consolidation-calculation.js";
import {
  deriveOverrideStatus,
  formatTenThousandths,
  normalizeDecimal4dp,
  parseDecimalToTenThousandths,
} from "./late-penalty-calculation.js";

type Tx = Prisma.TransactionClient;

/**
 * F-57/F-58 monitoring data assembly + consolidation engine
 * (FR-199–FR-203, BR-20/BR-NEW-02/BR-NEW-03, decisions 6/15/16/20),
 * Slice 6 Step 6.
 *
 * Completeness gating (decision 6 + BR-20/FR-160): consolidation is
 * blocked until the appointed panel meets the project's required
 * examiner count AND every ACTIVE appointed examiner has submitted
 * (a pending extra appointee is never silently excluded from the
 * mean), and the supervisor has submitted a sheet for every student
 * on the roster (F-39). Arithmetic is the exact rational mean in
 * `consolidation-calculation.ts`.
 *
 * Lifecycle: the submission that completes the set consolidates
 * automatically in its own transaction (FR-202) and moves the
 * project to CONSOLIDATED_PENDING_APPROVAL. Consolidation is
 * recomputable by the coordinator until approval (Step 7). An
 * assessment edit after consolidation but before approval
 * invalidates it — consolidated rows are deleted and the project
 * returns to INCOMPLETE_ASSESSMENTS until the coordinator
 * re-consolidates; an edit after approval recalculates and flips
 * to PENDING_COORDINATOR_REAPPROVAL (BR-NEW-03, with the BR-21
 * trigger as backstop). A late-penalty override recalculates a
 * live consolidation (F-44 post-action), flipping an approved
 * project to re-approval. Appointing another examiner after
 * consolidation invalidates it the same way; appointment after
 * approval is blocked by the appointment service.
 *
 * Effective late penalty (FR-152): one penalty per milestone
 * counts — the effective penalty attached to the milestone's
 * approved version, else its latest version — summed across
 * milestones. Superseded versions never double-count.
 *
 * Audit carries IDs/scores/status only, never feedback; the
 * coordinator outbox payload is summary + deep link, no scores.
 * Callers hold the institution lifecycle lock, so concurrent
 * consolidation serialises and an identical refresh is a no-op
 * (exactly one consolidation audit).
 */

export interface ConsolidationStudent {
  studentRegistrationId: string;
  studentUserId: string;
  fullName: string;
  matriculationNumber: string;
  isDesignatedSubmitter: boolean;
  supervisorAssessmentId: string | null;
  supervisorUserId: string | null;
  supervisorFullName: string | null;
  supervisorStatus: string;
  supervisorCriterionScores: unknown;
  supervisorTotalScore: string | null;
  supervisorFeedback: string | null;
  supervisorRevisionNumber: number;
  supervisorEditReason: string | null;
  supervisorSubmittedAt: Date | null;
  supervisorLastEditedAt: Date | null;
}

export interface ConsolidationExaminer {
  appointmentId: string;
  assessmentId: string | null;
  examinerUserId: string;
  examinerFullName: string;
  status: string;
  documentCriterionScores: unknown;
  documentSubtotalScore: string | null;
  defenceCriterionScores: unknown;
  defenceSubtotalScore: string | null;
  examinerTotalScore: string | null;
  formalFeedback: string | null;
  revisionNumber: number;
  editReason: string | null;
  submittedAt: Date | null;
  lastEditedAt: Date | null;
}

export interface ConsolidationPenalty {
  penaltyId: string;
  submissionVersionId: string;
  milestoneId: string;
  milestoneTitle: string;
  milestoneType: string;
  versionNumber: number;
  calculatedPenaltyMarks: string;
  overriddenPenaltyMarks: string | null;
  effectivePenaltyMarks: string;
  overrideStatus: string;
  countedInConsolidation: boolean;
}

export interface ConsolidatedResultRow {
  id: string;
  student_registration_id: string;
  student_user_id: string;
  consolidated_examiner_doc_score: { toString(): string };
  consolidated_examiner_defence_score: { toString(): string };
  consolidated_examiner_total_score: { toString(): string };
  individual_supervisor_score: { toString(): string };
  gross_score: { toString(): string };
  effective_late_penalty: { toString(): string };
  net_unrounded_score: { toString(): string };
  final_rounded_score: { toString(): string };
  letter_grade: string;
  academic_outcome: string;
  consolidation_method_used: string;
  is_published: boolean;
  consolidated_at: Date;
  updated_at: Date;
}

export interface ProjectAssessmentData {
  projectId: string;
  institutionId: string;
  programmeId: string;
  academicSessionId: string;
  projectType: string;
  groupId: string | null;
  groupCode: string | null;
  approvedTopicTitle: string | null;
  lifecycleStatus: string;
  resultApprovalStatus: string;
  publishedAt: Date | null;
  requiredExaminerCount: number;
  assignedSupervisorUserId: string | null;
  assignedSupervisorName: string | null;
  students: ConsolidationStudent[];
  examiners: ConsolidationExaminer[];
  penalties: ConsolidationPenalty[];
  effectiveLatePenaltyTotal: string;
  results: ConsolidatedResultRow[];
  submittedExaminerCount: number;
  supervisorSubmittedCount: number;
  isComplete: boolean;
  readinessStatus: AssessmentReadinessStatus;
}

const SUBMITTED_STATUSES: string[] = [
  AssessmentSubmissionStatus.SUBMITTED,
  AssessmentSubmissionStatus.PUBLISHED_LOCKED,
];

export function deriveReadinessStatus(input: {
  resultApprovalStatus: string;
  isComplete: boolean;
}): AssessmentReadinessStatus {
  switch (input.resultApprovalStatus) {
    case ResultApprovalStatus.PUBLISHED:
      return "PUBLISHED";
    case ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION:
      return "APPROVED_READY_FOR_PUBLICATION";
    case ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL:
      return "PENDING_COORDINATOR_REAPPROVAL";
    case ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL:
      return "CONSOLIDATED_PENDING_APPROVAL";
    default:
      return input.isComplete
        ? "READY_FOR_CONSOLIDATION"
        : "AWAITING_ASSESSMENTS";
  }
}

function decimalOrNull(
  value: { toString(): string } | null | undefined,
  submitted: boolean,
): string | null {
  if (!submitted || value === null || value === undefined) return null;
  return normalizeDecimal4dp(value.toString());
}

/**
 * Bulk assembly for monitoring (many projects) and the sheet /
 * engine (one project). Coordinator-only data: submitted scores
 * and feedback are loaded here and must never serialise to any
 * other actor (BR-17/BR-25).
 */
export async function loadProjectAssessmentData(
  tx: Tx,
  input: {
    institutionId: string;
    projectIds: string[];
    includePenalties: boolean;
  },
): Promise<Map<string, ProjectAssessmentData>> {
  const result = new Map<string, ProjectAssessmentData>();
  if (input.projectIds.length === 0) return result;
  const institutionId = input.institutionId;
  const projectIds = input.projectIds;

  const projects = await tx.projects.findMany({
    where: { institution_id: institutionId, id: { in: projectIds } },
    select: {
      id: true,
      programme_id: true,
      academic_session_id: true,
      project_type: true,
      approved_topic_title: true,
      current_supervisor_user_id: true,
      required_examiner_panel_size: true,
      lifecycle_status: true,
      result_approval_status: true,
      published_at: true,
    },
  });
  const foundIds = projects.map((p) => p.id);
  if (foundIds.length === 0) return result;

  const [
    groups,
    registrations,
    members,
    appointments,
    examinerAssessments,
    supervisorAssessments,
    consolidated,
    penalties,
    versions,
    milestoneStates,
  ] = await Promise.all([
    tx.project_groups.findMany({
      where: { institution_id: institutionId, project_id: { in: foundIds } },
      select: { id: true, project_id: true, group_code: true },
    }),
    tx.student_project_registrations.findMany({
      where: { institution_id: institutionId, project_id: { in: foundIds } },
      select: {
        id: true,
        project_id: true,
        student_user_id: true,
        matriculation_number: true,
      },
    }),
    tx.project_group_members.findMany({
      where: {
        institution_id: institutionId,
        project_id: { in: foundIds },
        member_status: "ACTIVE",
      },
      select: {
        project_id: true,
        student_registration_id: true,
        is_designated_submitter: true,
      },
    }),
    tx.examiner_appointments.findMany({
      where: {
        institution_id: institutionId,
        project_id: { in: foundIds },
        status: "ACTIVE",
      },
      orderBy: [{ appointed_at: "asc" }, { id: "asc" }],
      select: {
        id: true,
        project_id: true,
        examiner_user_id: true,
        appointed_at: true,
      },
    }),
    tx.examiner_assessments.findMany({
      where: { institution_id: institutionId, project_id: { in: foundIds } },
      select: {
        id: true,
        project_id: true,
        examiner_appointment_id: true,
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
      },
    }),
    tx.supervisor_assessments.findMany({
      where: { institution_id: institutionId, project_id: { in: foundIds } },
      select: {
        id: true,
        project_id: true,
        student_registration_id: true,
        supervisor_user_id: true,
        criterion_scores_jsonb: true,
        supervisor_total_score: true,
        qualitative_feedback: true,
        status: true,
        revision_number: true,
        edit_reason: true,
        submitted_at: true,
        last_edited_at: true,
      },
    }),
    tx.consolidated_student_results.findMany({
      where: { institution_id: institutionId, project_id: { in: foundIds } },
      select: {
        id: true,
        project_id: true,
        student_registration_id: true,
        student_user_id: true,
        consolidated_examiner_doc_score: true,
        consolidated_examiner_defence_score: true,
        consolidated_examiner_total_score: true,
        individual_supervisor_score: true,
        gross_score: true,
        effective_late_penalty: true,
        net_unrounded_score: true,
        final_rounded_score: true,
        letter_grade: true,
        academic_outcome: true,
        consolidation_method_used: true,
        is_published: true,
        consolidated_at: true,
        updated_at: true,
      },
    }),
    input.includePenalties
      ? tx.project_late_penalties.findMany({
          where: {
            institution_id: institutionId,
            project_id: { in: foundIds },
          },
          select: {
            id: true,
            project_id: true,
            submission_version_id: true,
            calculated_penalty_marks: true,
            overridden_penalty_marks: true,
            effective_penalty_marks: true,
            is_overridden: true,
          },
        })
      : Promise.resolve([]),
    input.includePenalties
      ? tx.submission_versions.findMany({
          where: {
            institution_id: institutionId,
            project_id: { in: foundIds },
          },
          select: {
            id: true,
            project_id: true,
            milestone_id: true,
            version_number: true,
          },
        })
      : Promise.resolve([]),
    input.includePenalties
      ? tx.project_milestone_states.findMany({
          where: {
            institution_id: institutionId,
            project_id: { in: foundIds },
          },
          select: {
            project_id: true,
            milestone_id: true,
            approved_version_id: true,
          },
        })
      : Promise.resolve([]),
  ]);

  const milestoneIds = [...new Set(versions.map((v) => v.milestone_id))];
  const milestones =
    milestoneIds.length === 0
      ? []
      : await tx.programme_milestones.findMany({
          where: { institution_id: institutionId, id: { in: milestoneIds } },
          select: { id: true, title: true, milestone_type: true },
        });
  const milestoneById = new Map(milestones.map((m) => [m.id, m]));
  const versionById = new Map(versions.map((v) => [v.id, v]));

  const userIds = new Set<string>();
  for (const r of registrations) userIds.add(r.student_user_id);
  for (const a of appointments) userIds.add(a.examiner_user_id);
  for (const s of supervisorAssessments) userIds.add(s.supervisor_user_id);
  for (const p of projects) {
    if (p.current_supervisor_user_id !== null) {
      userIds.add(p.current_supervisor_user_id);
    }
  }
  const users =
    userIds.size === 0
      ? []
      : await tx.users.findMany({
          where: { institution_id: institutionId, id: { in: [...userIds] } },
          select: { id: true, full_name: true },
        });
  const userName = new Map(users.map((u) => [u.id, u.full_name]));

  const groupByProject = new Map(groups.map((g) => [g.project_id, g]));
  const memberByRegistration = new Map(
    members.map((m) => [m.student_registration_id, m]),
  );
  const examinerAssessmentByAppointment = new Map(
    examinerAssessments.map((a) => [a.examiner_appointment_id, a]),
  );
  const supervisorByRegistration = new Map(
    supervisorAssessments.map((s) => [s.student_registration_id, s]),
  );

  for (const project of projects) {
    const isGroup = project.project_type === ProjectType.GROUP;
    const roster = registrations
      .filter(
        (r) =>
          r.project_id === project.id &&
          (!isGroup || memberByRegistration.has(r.id)),
      )
      .sort((a, b) =>
        a.matriculation_number.localeCompare(b.matriculation_number),
      );
    const students: ConsolidationStudent[] = roster.map((registration) => {
      const sheet = supervisorByRegistration.get(registration.id);
      const status = sheet?.status ?? AssessmentSubmissionStatus.PENDING;
      const submitted = SUBMITTED_STATUSES.includes(status);
      return {
        studentRegistrationId: registration.id,
        studentUserId: registration.student_user_id,
        fullName: userName.get(registration.student_user_id) ?? "Unknown student",
        matriculationNumber: registration.matriculation_number,
        isDesignatedSubmitter:
          memberByRegistration.get(registration.id)
            ?.is_designated_submitter ?? false,
        supervisorAssessmentId: sheet?.id ?? null,
        supervisorUserId: sheet?.supervisor_user_id ?? null,
        supervisorFullName:
          sheet === undefined
            ? null
            : (userName.get(sheet.supervisor_user_id) ?? null),
        supervisorStatus: status,
        supervisorCriterionScores: sheet?.criterion_scores_jsonb ?? [],
        supervisorTotalScore: decimalOrNull(
          sheet?.supervisor_total_score,
          submitted,
        ),
        supervisorFeedback: submitted
          ? (sheet?.qualitative_feedback ?? null)
          : null,
        supervisorRevisionNumber: sheet?.revision_number ?? 1,
        supervisorEditReason: sheet?.edit_reason ?? null,
        supervisorSubmittedAt: sheet?.submitted_at ?? null,
        supervisorLastEditedAt: sheet?.last_edited_at ?? null,
      };
    });

    const examiners: ConsolidationExaminer[] = appointments
      .filter((a) => a.project_id === project.id)
      .map((appointment) => {
        const sheet = examinerAssessmentByAppointment.get(appointment.id);
        const status = sheet?.status ?? AssessmentSubmissionStatus.PENDING;
        const submitted = SUBMITTED_STATUSES.includes(status);
        return {
          appointmentId: appointment.id,
          assessmentId: sheet?.id ?? null,
          examinerUserId: appointment.examiner_user_id,
          examinerFullName:
            userName.get(appointment.examiner_user_id) ?? "Unknown examiner",
          status,
          documentCriterionScores:
            sheet?.document_criterion_scores_jsonb ?? [],
          documentSubtotalScore: decimalOrNull(
            sheet?.document_subtotal_score,
            submitted,
          ),
          defenceCriterionScores: sheet?.defence_criterion_scores_jsonb ?? [],
          defenceSubtotalScore: decimalOrNull(
            sheet?.defence_subtotal_score,
            submitted,
          ),
          examinerTotalScore: decimalOrNull(
            sheet?.examiner_total_score,
            submitted,
          ),
          formalFeedback: submitted
            ? (sheet?.formal_examination_feedback ?? null)
            : null,
          revisionNumber: sheet?.revision_number ?? 1,
          editReason: sheet?.edit_reason ?? null,
          submittedAt: sheet?.submitted_at ?? null,
          lastEditedAt: sheet?.last_edited_at ?? null,
        };
      });

    // One counted penalty per milestone: approved version, else latest.
    const countedVersionByMilestone = new Map<string, string>();
    for (const state of milestoneStates.filter(
      (s) => s.project_id === project.id,
    )) {
      if (state.approved_version_id !== null) {
        countedVersionByMilestone.set(
          state.milestone_id,
          state.approved_version_id,
        );
      }
    }
    const latestByMilestone = new Map<string, { id: string; version: number }>();
    for (const version of versions.filter((v) => v.project_id === project.id)) {
      const current = latestByMilestone.get(version.milestone_id);
      if (current === undefined || version.version_number > current.version) {
        latestByMilestone.set(version.milestone_id, {
          id: version.id,
          version: version.version_number,
        });
      }
    }
    for (const [milestoneId, latest] of latestByMilestone) {
      if (!countedVersionByMilestone.has(milestoneId)) {
        countedVersionByMilestone.set(milestoneId, latest.id);
      }
    }
    const countedVersionIds = new Set(countedVersionByMilestone.values());
    let effectivePenaltyTt = 0;
    const projectPenalties: ConsolidationPenalty[] = penalties
      .filter((p) => p.project_id === project.id)
      .map((penalty) => {
        const version = versionById.get(penalty.submission_version_id);
        const milestone =
          version === undefined
            ? undefined
            : milestoneById.get(version.milestone_id);
        const counted = countedVersionIds.has(penalty.submission_version_id);
        if (counted) {
          effectivePenaltyTt += parseDecimalToTenThousandths(
            penalty.effective_penalty_marks.toString(),
          );
        }
        return {
          penaltyId: penalty.id,
          submissionVersionId: penalty.submission_version_id,
          milestoneId: version?.milestone_id ?? "",
          milestoneTitle: milestone?.title ?? "Milestone",
          milestoneType: milestone?.milestone_type ?? "INTERIM",
          versionNumber: version?.version_number ?? 0,
          calculatedPenaltyMarks: normalizeDecimal4dp(
            penalty.calculated_penalty_marks.toString(),
          ),
          overriddenPenaltyMarks:
            penalty.overridden_penalty_marks === null
              ? null
              : normalizeDecimal4dp(
                  penalty.overridden_penalty_marks.toString(),
                ),
          effectivePenaltyMarks: normalizeDecimal4dp(
            penalty.effective_penalty_marks.toString(),
          ),
          overrideStatus: deriveOverrideStatus(penalty),
          countedInConsolidation: counted,
        };
      })
      .sort(
        (a, b) =>
          a.milestoneTitle.localeCompare(b.milestoneTitle) ||
          a.versionNumber - b.versionNumber,
      );

    const submittedExaminerCount = examiners.filter((e) =>
      SUBMITTED_STATUSES.includes(e.status),
    ).length;
    const supervisorSubmittedCount = students.filter((s) =>
      SUBMITTED_STATUSES.includes(s.supervisorStatus),
    ).length;
    const isComplete =
      examiners.length >= project.required_examiner_panel_size &&
      submittedExaminerCount === examiners.length &&
      students.length > 0 &&
      supervisorSubmittedCount === students.length;
    const group = groupByProject.get(project.id);

    result.set(project.id, {
      projectId: project.id,
      institutionId,
      programmeId: project.programme_id,
      academicSessionId: project.academic_session_id,
      projectType: project.project_type,
      groupId: group?.id ?? null,
      groupCode: group?.group_code ?? null,
      approvedTopicTitle: project.approved_topic_title,
      lifecycleStatus: project.lifecycle_status,
      resultApprovalStatus: project.result_approval_status,
      publishedAt: project.published_at,
      requiredExaminerCount: project.required_examiner_panel_size,
      assignedSupervisorUserId: project.current_supervisor_user_id,
      assignedSupervisorName:
        project.current_supervisor_user_id === null
          ? null
          : (userName.get(project.current_supervisor_user_id) ?? null),
      students,
      examiners,
      penalties: projectPenalties,
      effectiveLatePenaltyTotal: formatTenThousandths(effectivePenaltyTt),
      results: consolidated.filter((r) => r.project_id === project.id),
      submittedExaminerCount,
      supervisorSubmittedCount,
      isComplete,
      readinessStatus: deriveReadinessStatus({
        resultApprovalStatus: project.result_approval_status,
        isComplete,
      }),
    });
  }
  return result;
}

export interface ConsolidationActor {
  actor: CoordinatorActor;
  auditAppend: typeof appendAuditRecord;
  structureService: AssessmentStructureService;
}

async function loadStructureForProject(
  tx: Tx,
  structureService: AssessmentStructureService,
  data: ProjectAssessmentData,
): Promise<AssessmentStructureWire> {
  const [programme, session] = await Promise.all([
    tx.programmes.findFirst({
      where: { id: data.programmeId, institution_id: data.institutionId },
      select: { name: true, code: true, status: true },
    }),
    tx.academic_sessions.findFirst({
      where: {
        id: data.academicSessionId,
        institution_id: data.institutionId,
      },
      select: { session_label: true, status: true },
    }),
  ]);
  return structureService.getFullStructure(tx, {
    institutionId: data.institutionId,
    programmeId: data.programmeId,
    programmeName: programme?.name ?? "Programme",
    programmeCode: programme?.code ?? "—",
    academicSessionId: data.academicSessionId,
    academicSessionLabel: session?.session_label ?? "Session",
    academicSessionStatus: (session?.status ??
      "ACTIVE") as AssessmentStructureWire["academic_session_status"],
  });
}

function resultSnapshot(
  data: ProjectAssessmentData,
): Record<string, AuditStateSnapshot> {
  return {
    result_approval_status: data.resultApprovalStatus,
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
        final_rounded_score: row.final_rounded_score.toString(),
        letter_grade: row.letter_grade,
        academic_outcome: row.academic_outcome,
      }))
      .sort((a, b) =>
        a.student_registration_id.localeCompare(b.student_registration_id),
      ),
  };
}

async function notifyCoordinatorsOfConsolidation(
  tx: Tx,
  data: ProjectAssessmentData,
  action: "CONSOLIDATED" | "RECALCULATED",
): Promise<void> {
  const appointments = await tx.coordinator_appointments.findMany({
    where: {
      institution_id: data.institutionId,
      programme_id: data.programmeId,
      academic_session_id: data.academicSessionId,
      status: "ACTIVE",
    },
    select: { user_id: true },
  });
  const coordinatorIds = [...new Set(appointments.map((a) => a.user_id))];
  if (coordinatorIds.length === 0) return;
  const [institution, programme, session, users] = await Promise.all([
    tx.institutions.findFirst({
      where: { id: data.institutionId },
      select: { name: true },
    }),
    tx.programmes.findFirst({
      where: { id: data.programmeId, institution_id: data.institutionId },
      select: { name: true, code: true },
    }),
    tx.academic_sessions.findFirst({
      where: {
        id: data.academicSessionId,
        institution_id: data.institutionId,
      },
      select: { session_label: true },
    }),
    tx.users.findMany({
      where: { id: { in: coordinatorIds }, institution_id: data.institutionId },
      select: { email: true, full_name: true },
    }),
  ]);
  for (const user of users) {
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: data.institutionId,
        event_type: RESULT_CONSOLIDATION_NOTIFICATION_EVENT,
        aggregate_type: "project",
        aggregate_id: data.projectId,
        payload_jsonb: {
          institution_id: data.institutionId,
          institution_name: institution?.name ?? "Clario institution",
          email: user.email,
          full_name: user.full_name,
          programme_name: programme?.name ?? "Programme",
          programme_code: programme?.code ?? "—",
          academic_session_label: session?.session_label ?? "Session",
          deep_link_path: `/coordinator/projects/${data.projectId}/consolidated-sheet`,
          project_id: data.projectId,
          action,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }
}

export interface ConsolidateOutcome {
  consolidated: boolean;
  changed: boolean;
  resultApprovalStatus: string;
  data: ProjectAssessmentData;
}

/**
 * Consolidates (or recalculates) one project inside the caller's
 * transaction. Incomplete sets return `consolidated: false`
 * without writing; the coordinator refresh endpoint translates
 * that to 409 ASSESSMENT_CONSOLIDATION_INCOMPLETE. Published
 * projects throw BR-21. An identical recalculation writes nothing
 * (no audit, no notification) — concurrent refreshes serialised
 * by the lifecycle lock therefore produce exactly one
 * consolidation.
 */
export async function consolidateProjectInTransaction(
  tx: Tx,
  context: ConsolidationActor,
  input: {
    institutionId: string;
    projectId: string;
    notifyCoordinators: boolean;
  },
): Promise<ConsolidateOutcome> {
  const loaded = await loadProjectAssessmentData(tx, {
    institutionId: input.institutionId,
    projectIds: [input.projectId],
    includePenalties: true,
  });
  const data = loaded.get(input.projectId);
  if (data === undefined) {
    throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
  }
  if (
    data.resultApprovalStatus === ResultApprovalStatus.PUBLISHED ||
    data.publishedAt !== null ||
    data.lifecycleStatus === ProjectLifecycleStatus.RESULTS_PUBLISHED ||
    data.lifecycleStatus === ProjectLifecycleStatus.COMPLETED
  ) {
    throw new AppError(
      ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
      "This project's results have been published; consolidation is locked (BR-21).",
    );
  }
  if (!data.isComplete) {
    return {
      consolidated: false,
      changed: false,
      resultApprovalStatus: data.resultApprovalStatus,
      data,
    };
  }

  const structure = await loadStructureForProject(
    tx,
    context.structureService,
    data,
  );
  if (
    structure.examiner_consolidation_method !==
    ConsolidationMethod.ARITHMETIC_MEAN
  ) {
    // Decision 15: other methods are rejected at config time, so a
    // stored non-mean method means the row bypassed the contract.
    throw new AppError(
      ERROR_CODES.SERVICE_UNAVAILABLE,
      "Only ARITHMETIC_MEAN consolidation is supported (decision 15).",
    );
  }

  const previousSnapshot = resultSnapshot(data);
  const previousStatus = data.resultApprovalStatus;
  const nextStatus =
    previousStatus === ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL
      ? ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL
      : ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL;
  const now = new Date();
  const existingByRegistration = new Map(
    data.results.map((row) => [row.student_registration_id, row]),
  );
  let changed = previousStatus !== nextStatus;

  for (const student of data.students) {
    const calculation = calculateConsolidation({
      examinerDocumentScores: data.examiners.map(
        (e) => e.documentSubtotalScore as string,
      ),
      examinerDefenceScores: data.examiners.map(
        (e) => e.defenceSubtotalScore as string,
      ),
      examinerTotalScores: data.examiners.map(
        (e) => e.examinerTotalScore as string,
      ),
      individualSupervisorScore: student.supervisorTotalScore as string,
      effectiveLatePenalty: data.effectiveLatePenaltyTotal,
      passMarkThreshold: structure.pass_mark_threshold,
      totalMaxMarks: structure.total_max_marks,
      finalRoundingMode: structure.final_rounding_mode,
      gradeScaleBands: structure.grade_scale_bands,
    });
    const values = {
      consolidated_examiner_doc_score:
        calculation.consolidatedExaminerDocumentScore,
      consolidated_examiner_defence_score:
        calculation.consolidatedExaminerDefenceScore,
      consolidated_examiner_total_score:
        calculation.consolidatedExaminerTotalScore,
      individual_supervisor_score: calculation.individualSupervisorScore,
      gross_score: calculation.grossScore,
      effective_late_penalty: calculation.effectiveLatePenalty,
      net_unrounded_score: calculation.netUnroundedScore,
      final_rounded_score: calculation.finalRoundedScore,
      letter_grade: calculation.letterGrade,
      academic_outcome: calculation.academicOutcome,
      consolidation_method_used: ConsolidationMethod.ARITHMETIC_MEAN,
      cond_assessments_completed: true,
    };
    const existing = existingByRegistration.get(
      student.studentRegistrationId,
    );
    const identical =
      existing !== undefined &&
      normalizeDecimal4dp(
        existing.consolidated_examiner_doc_score.toString(),
      ) === values.consolidated_examiner_doc_score &&
      normalizeDecimal4dp(
        existing.consolidated_examiner_defence_score.toString(),
      ) === values.consolidated_examiner_defence_score &&
      normalizeDecimal4dp(
        existing.consolidated_examiner_total_score.toString(),
      ) === values.consolidated_examiner_total_score &&
      normalizeDecimal4dp(existing.individual_supervisor_score.toString()) ===
        values.individual_supervisor_score &&
      normalizeDecimal4dp(existing.gross_score.toString()) ===
        values.gross_score &&
      normalizeDecimal4dp(existing.effective_late_penalty.toString()) ===
        values.effective_late_penalty &&
      normalizeDecimal4dp(existing.net_unrounded_score.toString()) ===
        values.net_unrounded_score &&
      Number(existing.final_rounded_score.toString()).toFixed(2) ===
        values.final_rounded_score &&
      existing.letter_grade === values.letter_grade &&
      existing.academic_outcome === values.academic_outcome &&
      existing.consolidation_method_used ===
        values.consolidation_method_used &&
      !existing.is_published;
    if (identical) continue;
    changed = true;
    if (existing === undefined) {
      await tx.consolidated_student_results.create({
        data: {
          institution_id: data.institutionId,
          programme_id: data.programmeId,
          academic_session_id: data.academicSessionId,
          project_id: data.projectId,
          student_registration_id: student.studentRegistrationId,
          student_user_id: student.studentUserId,
          ...values,
          consolidated_at: now,
          updated_at: now,
        },
      });
    } else {
      await tx.consolidated_student_results.update({
        where: { id: existing.id },
        data: { ...values, consolidated_at: now, updated_at: now },
      });
    }
  }

  // Drop stale rows for students no longer on the roster.
  const rosterIds = new Set(
    data.students.map((s) => s.studentRegistrationId),
  );
  const stale = data.results.filter(
    (row) => !rosterIds.has(row.student_registration_id) && !row.is_published,
  );
  if (stale.length > 0) {
    changed = true;
    await tx.consolidated_student_results.deleteMany({
      where: { id: { in: stale.map((row) => row.id) } },
    });
  }

  if (!changed) {
    return {
      consolidated: true,
      changed: false,
      resultApprovalStatus: previousStatus,
      data,
    };
  }

  await tx.projects.update({
    where: { id: data.projectId },
    data: { result_approval_status: nextStatus, updated_at: now },
  });

  const reloaded = await loadProjectAssessmentData(tx, {
    institutionId: input.institutionId,
    projectIds: [input.projectId],
    includePenalties: true,
  });
  const resulting = reloaded.get(input.projectId) as ProjectAssessmentData;
  await appendScopedAudit(context.auditAppend, tx, {
    institutionId: data.institutionId,
    programmeId: data.programmeId,
    academicSessionId: data.academicSessionId,
    projectId: data.projectId,
    actor: context.actor,
    actionCode: AUDIT_ACTIONS.RESULT_CONSOLIDATED,
    targetEntityType: "project",
    targetEntityId: data.projectId,
    previousState: previousSnapshot,
    resultingState: {
      ...resultSnapshot(resulting),
      consolidation_method: ConsolidationMethod.ARITHMETIC_MEAN,
      final_rounding_mode: structure.final_rounding_mode,
      examiner_count: data.examiners.length,
      required_examiner_count: data.requiredExaminerCount,
    },
    isConfidentialAcademicPayload: true,
  });
  if (input.notifyCoordinators) {
    await notifyCoordinatorsOfConsolidation(
      tx,
      resulting,
      previousStatus === ResultApprovalStatus.INCOMPLETE_ASSESSMENTS
        ? "CONSOLIDATED"
        : "RECALCULATED",
    );
  }
  return {
    consolidated: true,
    changed: true,
    resultApprovalStatus: nextStatus,
    data: resulting,
  };
}

/**
 * Invalidates a live consolidation (assessment edit / new examiner
 * appointment before approval): rows deleted, project back to
 * INCOMPLETE_ASSESSMENTS, audited. No-op when nothing consolidated.
 */
export async function invalidateConsolidationInTransaction(
  tx: Tx,
  context: Pick<ConsolidationActor, "actor" | "auditAppend">,
  input: { institutionId: string; projectId: string; reason: string },
): Promise<string> {
  const loaded = await loadProjectAssessmentData(tx, {
    institutionId: input.institutionId,
    projectIds: [input.projectId],
    includePenalties: false,
  });
  const data = loaded.get(input.projectId);
  if (data === undefined) {
    throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
  }
  if (
    data.resultApprovalStatus !==
      ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL &&
    data.results.length === 0
  ) {
    return data.resultApprovalStatus;
  }
  const previousSnapshot = resultSnapshot(data);
  await tx.consolidated_student_results.deleteMany({
    where: {
      institution_id: input.institutionId,
      project_id: input.projectId,
      is_published: false,
    },
  });
  const now = new Date();
  await tx.projects.update({
    where: { id: input.projectId },
    data: {
      result_approval_status: ResultApprovalStatus.INCOMPLETE_ASSESSMENTS,
      updated_at: now,
    },
  });
  await appendScopedAudit(context.auditAppend, tx, {
    institutionId: data.institutionId,
    programmeId: data.programmeId,
    academicSessionId: data.academicSessionId,
    projectId: data.projectId,
    actor: context.actor,
    actionCode: AUDIT_ACTIONS.RESULT_CONSOLIDATION_INVALIDATED,
    targetEntityType: "project",
    targetEntityId: data.projectId,
    previousState: previousSnapshot,
    resultingState: {
      result_approval_status: ResultApprovalStatus.INCOMPLETE_ASSESSMENTS,
      invalidation_reason: input.reason,
    },
    isConfidentialAcademicPayload: true,
  });
  return ResultApprovalStatus.INCOMPLETE_ASSESSMENTS;
}

/**
 * Assessment submit/edit hook (FR-202/BR-NEW-03), called inside
 * the examiner/supervisor submit transaction after the sheet write
 * (and after the existing re-approval flip). Returns the project's
 * resulting result-approval status for the response/audit.
 */
export async function handleAssessmentSubmittedInTransaction(
  tx: Tx,
  context: ConsolidationActor,
  input: {
    institutionId: string;
    projectId: string;
    isEdit: boolean;
    previousResultApprovalStatus: string;
  },
): Promise<string> {
  const project = await tx.projects.findFirst({
    where: { id: input.projectId, institution_id: input.institutionId },
    select: { result_approval_status: true },
  });
  const current =
    project?.result_approval_status ??
    ResultApprovalStatus.INCOMPLETE_ASSESSMENTS;

  if (input.isEdit) {
    if (
      input.previousResultApprovalStatus ===
        ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION ||
      current === ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL
    ) {
      // BR-NEW-03: recalculate so re-approval sees fresh numbers.
      const outcome = await consolidateProjectInTransaction(tx, context, {
        institutionId: input.institutionId,
        projectId: input.projectId,
        notifyCoordinators: false,
      });
      return outcome.resultApprovalStatus;
    }
    if (
      input.previousResultApprovalStatus ===
      ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL
    ) {
      return invalidateConsolidationInTransaction(tx, context, {
        institutionId: input.institutionId,
        projectId: input.projectId,
        reason: "ASSESSMENT_EDITED_AFTER_CONSOLIDATION",
      });
    }
    return current;
  }

  if (current === ResultApprovalStatus.INCOMPLETE_ASSESSMENTS) {
    const outcome = await consolidateProjectInTransaction(tx, context, {
      institutionId: input.institutionId,
      projectId: input.projectId,
      notifyCoordinators: true,
    });
    return outcome.resultApprovalStatus;
  }
  if (
    current === ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL ||
    current === ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL
  ) {
    const outcome = await consolidateProjectInTransaction(tx, context, {
      institutionId: input.institutionId,
      projectId: input.projectId,
      notifyCoordinators: false,
    });
    return outcome.resultApprovalStatus;
  }
  return current;
}

/**
 * Late-penalty override hook (F-44 post-action): recalculates a
 * live consolidation; an approved project flips to re-approval.
 * No-op before consolidation (the coordinator refresh picks the
 * new penalty up) and after publication (override already 409s).
 */
export async function handleLatePenaltyOverriddenInTransaction(
  tx: Tx,
  context: ConsolidationActor,
  input: { institutionId: string; projectId: string },
): Promise<string> {
  const project = await tx.projects.findFirst({
    where: { id: input.projectId, institution_id: input.institutionId },
    select: { result_approval_status: true },
  });
  const current =
    project?.result_approval_status ??
    ResultApprovalStatus.INCOMPLETE_ASSESSMENTS;
  if (
    current !== ResultApprovalStatus.CONSOLIDATED_PENDING_APPROVAL &&
    current !== ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL &&
    current !== ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION
  ) {
    return current;
  }
  if (current === ResultApprovalStatus.APPROVED_READY_FOR_PUBLICATION) {
    await tx.projects.update({
      where: { id: input.projectId },
      data: {
        result_approval_status:
          ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL,
        updated_at: new Date(),
      },
    });
  }
  const outcome = await consolidateProjectInTransaction(tx, context, {
    institutionId: input.institutionId,
    projectId: input.projectId,
    notifyCoordinators: true,
  });
  return outcome.resultApprovalStatus;
}

/** Criterion scores for the coordinator sheet (validated JSONB). */
export function sheetCriterionScores(value: unknown, label: string) {
  return parseStoredCriterionScores(value, label);
}
