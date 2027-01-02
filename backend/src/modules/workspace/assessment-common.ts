import { ResultApprovalStatus } from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type { AssessmentCriterionBody } from "./assessment-structure.schemas.js";
import {
  storedCriterionScoresSchema,
  type CriterionScoreInput,
  type StoredCriterionScore,
} from "./assessment.schemas.js";
import {
  formatTenThousandths,
  normalizeDecimal4dp,
  parseDecimalToTenThousandths,
} from "./late-penalty-calculation.js";

type Tx = Prisma.TransactionClient;

/**
 * Shared assessment machinery (Slice 6 Steps 4–5): examiner
 * (F-52–F-55) and supervisor (F-56/F-39) assessments follow the
 * same draft/submit/edit/re-approval/lock rules against the live
 * F-51 structure, so score validation, stored-JSONB parsing,
 * audit snapshots, structure locking, the BR-NEW-03 re-approval
 * flip, coordinator notification and BR-21 trigger translation
 * live here once. Arithmetic is integer ten-thousandths only;
 * wire values are exact NUMERIC(10,4) strings.
 */

export function assessmentValidationError(
  field: string,
  message: string,
): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

export function assessmentStateConflict(message: string): AppError {
  return new AppError(ERROR_CODES.ASSESSMENT_STATE_CONFLICT, message);
}

export function assessmentPublishedLocked(): AppError {
  return new AppError(
    ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
    "This project's results have been published; the assessment is locked (BR-21).",
  );
}

/** Translates BR-21 trigger exceptions to clean errors (never 500). */
export function translateAssessmentTriggerError(
  error: unknown,
  editReasonRequirement: string,
): never {
  const message = error instanceof Error ? error.message : "";
  if (message.includes("PUBLICATION_LOCK_VIOLATION")) {
    throw assessmentPublishedLocked();
  }
  if (message.includes("mandatory edit_reason")) {
    throw assessmentValidationError(
      "edit_reason",
      `Editing a submitted assessment requires an edit_reason of 10–500 characters (${editReasonRequirement}).`,
    );
  }
  throw error;
}

/**
 * Edit-reason gate (FR-189/FR-197): mandatory when editing an
 * already-submitted assessment, rejected on first submission.
 */
export function assertAssessmentEditReason(
  isEdit: boolean,
  editReason: string | null,
  requirement: string,
): void {
  if (isEdit && editReason === null) {
    throw assessmentValidationError(
      "edit_reason",
      `Editing a submitted assessment requires an edit_reason of 10–500 characters (${requirement}).`,
    );
  }
  if (!isEdit && editReason !== null) {
    throw assessmentValidationError(
      "edit_reason",
      `edit_reason is only accepted when editing an already-submitted assessment (${requirement}).`,
    );
  }
}

export function parseStoredCriterionScores(
  value: unknown,
  label: string,
): StoredCriterionScore[] {
  const parsed = storedCriterionScoresSchema.safeParse(value);
  if (!parsed.success) {
    // JSONB has no DB integrity; a row this service did not write
    // fails closed rather than serialising unvalidated scores.
    throw new AppError(
      ERROR_CODES.SERVICE_UNAVAILABLE,
      `The stored ${label} assessment is invalid and cannot be read.`,
    );
  }
  return parsed.data;
}

/**
 * Validates supplied scores against the component criteria and
 * returns stored-form scores (structure order) + exact subtotal.
 */
export function validateCriterionScores(
  field: string,
  criteria: AssessmentCriterionBody[],
  inputs: CriterionScoreInput[],
): { scores: StoredCriterionScore[]; subtotal: string } {
  const byId = new Map(criteria.map((c) => [c.criterion_id, c]));
  const awarded = new Map<string, StoredCriterionScore>();
  for (const input of inputs) {
    const criterion = byId.get(input.criterion_id);
    if (criterion === undefined) {
      throw assessmentValidationError(
        field,
        `Unknown criterion_id "${input.criterion_id}" for this component; score against the current assessment structure (F-51).`,
      );
    }
    if (
      parseDecimalToTenThousandths(input.awarded_score) >
      parseDecimalToTenThousandths(criterion.max_marks)
    ) {
      throw assessmentValidationError(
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

/**
 * Decision 3 draft conformance: stored scores still fit the (new)
 * criteria — every criterion_id exists and no awarded score
 * exceeds its (possibly lowered) max. Unparseable JSONB never
 * conforms, so it is cleared rather than carried forward.
 */
export function criterionScoresConform(
  value: unknown,
  criteria: AssessmentCriterionBody[],
): boolean {
  const parsed = storedCriterionScoresSchema.safeParse(value);
  if (!parsed.success) return false;
  const maxById = new Map(
    criteria.map((c) => [
      c.criterion_id,
      parseDecimalToTenThousandths(c.max_marks),
    ]),
  );
  return parsed.data.every((score) => {
    const max = maxById.get(score.criterion_id);
    return (
      max !== undefined &&
      parseDecimalToTenThousandths(score.awarded_score) <= max
    );
  });
}

/** Audit snapshot of scores: IDs/scores only, never comment text. */
export function auditCriterionScores(scores: StoredCriterionScore[]) {
  return scores.map((score) => ({
    criterion_id: score.criterion_id,
    awarded_score: score.awarded_score,
    max_marks: score.max_marks,
  }));
}

/**
 * FR-177: a formal submission locks the structure; materialise
 * `is_locked` now (the effective lock already reads submitted
 * rows, including submissions against unconfigured defaults).
 */
export async function materialiseAssessmentStructureLock(
  tx: Tx,
  scope: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
  },
): Promise<void> {
  await tx.assessment_structures.updateMany({
    where: {
      institution_id: scope.institutionId,
      programme_id: scope.programmeId,
      academic_session_id: scope.academicSessionId,
      is_locked: false,
    },
    data: { is_locked: true },
  });
}

/**
 * BR-NEW-03: an edit after result approval flips the project to
 * PENDING_COORDINATOR_REAPPROVAL. The BR-21 trigger does the same
 * on the assessment UPDATE; asserting it here keeps the
 * response/audit independent of trigger visibility.
 */
export async function flipProjectToReapproval(
  tx: Tx,
  projectId: string,
  now: Date,
): Promise<string> {
  await tx.projects.update({
    where: { id: projectId },
    data: {
      result_approval_status:
        ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL,
      updated_at: now,
    },
  });
  return ResultApprovalStatus.PENDING_COORDINATOR_REAPPROVAL;
}

export type AssessmentNotificationAction =
  | "SUBMITTED"
  | "EDITED"
  | "REAPPROVAL_REQUIRED";

/**
 * Coordinator notification via transactional outbox (FR-188/
 * FR-190/FR-196/FR-197): summary + deep link only, never scores,
 * feedback or edit reason (FR-248, BR-17).
 */
export async function notifyCoordinatorsOfAssessment(
  tx: Tx,
  input: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
    projectId: string;
    eventType: string;
    action: AssessmentNotificationAction;
  },
): Promise<void> {
  const appointments = await tx.coordinator_appointments.findMany({
    where: {
      institution_id: input.institutionId,
      programme_id: input.programmeId,
      academic_session_id: input.academicSessionId,
      status: "ACTIVE",
    },
    select: { user_id: true },
  });
  const coordinatorIds = [...new Set(appointments.map((a) => a.user_id))];
  if (coordinatorIds.length === 0) return;

  const [institution, programme, session, users] = await Promise.all([
    tx.institutions.findFirst({
      where: { id: input.institutionId },
      select: { name: true },
    }),
    tx.programmes.findFirst({
      where: { id: input.programmeId, institution_id: input.institutionId },
      select: { name: true, code: true },
    }),
    tx.academic_sessions.findFirst({
      where: {
        id: input.academicSessionId,
        institution_id: input.institutionId,
      },
      select: { session_label: true },
    }),
    tx.users.findMany({
      where: {
        id: { in: coordinatorIds },
        institution_id: input.institutionId,
      },
      select: { id: true, full_name: true, email: true },
    }),
  ]);
  for (const user of users) {
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: input.institutionId,
        event_type: input.eventType,
        aggregate_type: "project",
        aggregate_id: input.projectId,
        payload_jsonb: {
          institution_id: input.institutionId,
          institution_name: institution?.name ?? "Clario institution",
          email: user.email,
          full_name: user.full_name,
          programme_name: programme?.name ?? "Programme",
          programme_code: programme?.code ?? "—",
          academic_session_label: session?.session_label ?? "Session",
          deep_link_path: `/coordinator/projects/${input.projectId}`,
          project_id: input.projectId,
          action: input.action,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }
}
