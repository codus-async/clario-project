import {
  LatePenaltyCalculationMode,
  type LatePenaltyOverrideStatus,
} from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * F-44 late-penalty calculation (FR-149, OD-05), Slice 5 Step 7.
 *
 * Exact decimal arithmetic only: NUMERIC(10,4) values are converted
 * to integer ten-thousandths, multiplied/capped as integers, and
 * formatted back to 4dp strings — no float ever touches a penalty
 * (AGENTS.md §3.4). Grace affects penalty only: `is_late` and the
 * stored `late_duration_minutes` stay deadline-exact (decision 16),
 * and penalty days are `ceil(max(0, late − grace) / 1440)`.
 *
 * Modes: FLAT_MARKS_PER_DAY = rate × days; PERCENTAGE_PER_DAY is
 * interpreted, pending OD-05, as percent of the 100-mark scale per
 * day, so marks = rate × days (same arithmetic, different meaning
 * until a non-100 scale exists); FIXED_FLAT_DEDUCTION = rate once
 * when penalty minutes > 0; DISABLED_ADVISORY_ONLY, a disabled
 * rule, or no rule at all = advisory zero. The cap applies as
 * `min(calculated, max_penalty_cap)` for enabled modes.
 *
 * A `project_late_penalties` row is created for EVERY late
 * submission, including disabled/unconfigured scopes (calculated =
 * effective = 0.0000), so the record exists for display (FR-152)
 * and a later rule change never rewrites it (decision 17,
 * non-retroactive). On-time submissions create no row.
 */

export interface LatePenaltyRuleInput {
  penaltiesEnabled: boolean;
  graceBufferMinutes: number;
  calculationMode: string;
  /** NUMERIC(10,4) string or Prisma Decimal (via toString). */
  penaltyRatePerUnit: string;
  maxPenaltyCap: string;
}

export interface LatePenaltyCalculation {
  /** Minutes beyond the grace buffer (0 when inside grace). */
  penaltyMinutes: number;
  /** ceil(penaltyMinutes / 1440). */
  penaltyDays: number;
  calculatedPenaltyMarks: string;
  calculatedTenThousandths: number;
}

const DECIMAL_4DP = /^(\d+)(?:\.(\d{1,4}))?$/;

/** Parses a non-negative ≤4dp decimal string to integer ten-thousandths. */
export function parseDecimalToTenThousandths(value: string): number {
  const match = DECIMAL_4DP.exec(value.trim());
  if (match === null) {
    throw new Error(`Not a NUMERIC(10,4) decimal string: ${value}`);
  }
  const whole = Number(match[1]);
  const fraction = Number((match[2] ?? "").padEnd(4, "0"));
  return whole * 10_000 + fraction;
}

/** Formats integer ten-thousandths as a 4dp decimal string. */
export function formatTenThousandths(value: number): string {
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  const whole = Math.floor(absolute / 10_000);
  const fraction = String(absolute % 10_000).padStart(4, "0");
  return `${sign}${String(whole)}.${fraction}`;
}

/** Normalises any ≤4dp decimal string to canonical 4dp form. */
export function normalizeDecimal4dp(value: string): string {
  return formatTenThousandths(parseDecimalToTenThousandths(value));
}

export function calculateLatePenalty(input: {
  lateDurationMinutes: number;
  rule: LatePenaltyRuleInput | null;
}): LatePenaltyCalculation {
  const zero: LatePenaltyCalculation = {
    penaltyMinutes: 0,
    penaltyDays: 0,
    calculatedPenaltyMarks: "0.0000",
    calculatedTenThousandths: 0,
  };
  const rule = input.rule;
  if (
    rule === null ||
    !rule.penaltiesEnabled ||
    rule.calculationMode ===
      LatePenaltyCalculationMode.DISABLED_ADVISORY_ONLY
  ) {
    return zero;
  }
  const penaltyMinutes = Math.max(
    0,
    input.lateDurationMinutes - rule.graceBufferMinutes,
  );
  if (penaltyMinutes === 0) {
    return zero;
  }
  const penaltyDays = Math.ceil(penaltyMinutes / 1440);
  const rate = parseDecimalToTenThousandths(rule.penaltyRatePerUnit);
  const cap = parseDecimalToTenThousandths(rule.maxPenaltyCap);
  let calculated: number;
  switch (rule.calculationMode) {
    case LatePenaltyCalculationMode.FLAT_MARKS_PER_DAY:
    case LatePenaltyCalculationMode.PERCENTAGE_PER_DAY:
      // Percentage: rate% of the 100-mark scale per day = rate marks
      // per day (OD-05 interpretation, see header).
      calculated = rate * penaltyDays;
      break;
    case LatePenaltyCalculationMode.FIXED_FLAT_DEDUCTION:
      calculated = rate;
      break;
    default:
      // Unknown mode value: fail safe to advisory zero, never invent
      // a deduction.
      return zero;
  }
  calculated = Math.min(calculated, cap);
  return {
    penaltyMinutes,
    penaltyDays,
    calculatedPenaltyMarks: formatTenThousandths(calculated),
    calculatedTenThousandths: calculated,
  };
}

/**
 * Records the penalty row for a late submission inside the caller's
 * transaction (Step 3 hook, FR-149). Always creates the row when
 * late — disabled/unconfigured scopes record 0.0000 — and stores
 * the deadline-exact late duration, not the grace-adjusted one.
 */
export async function recordLatePenaltyInTransaction(
  tx: Tx,
  input: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
    projectId: string;
    submissionVersionId: string;
    isLate: boolean;
    lateDurationMinutes: number;
  },
): Promise<void> {
  if (!input.isLate) {
    return;
  }
  const rule = await tx.late_penalty_rules.findFirst({
    where: {
      institution_id: input.institutionId,
      programme_id: input.programmeId,
      academic_session_id: input.academicSessionId,
    },
    select: {
      penalties_enabled: true,
      grace_buffer_minutes: true,
      calculation_mode: true,
      penalty_rate_per_unit: true,
      max_penalty_cap: true,
    },
  });
  const calculation = calculateLatePenalty({
    lateDurationMinutes: input.lateDurationMinutes,
    rule:
      rule === null
        ? null
        : {
            penaltiesEnabled: rule.penalties_enabled,
            graceBufferMinutes: rule.grace_buffer_minutes,
            calculationMode: rule.calculation_mode as string,
            penaltyRatePerUnit: rule.penalty_rate_per_unit.toString(),
            maxPenaltyCap: rule.max_penalty_cap.toString(),
          },
  });
  await tx.project_late_penalties.create({
    data: {
      institution_id: input.institutionId,
      project_id: input.projectId,
      submission_version_id: input.submissionVersionId,
      late_duration_minutes: input.lateDurationMinutes,
      calculated_penalty_marks: calculation.calculatedPenaltyMarks,
      effective_penalty_marks: calculation.calculatedPenaltyMarks,
    },
  });
}

/** FR-152 status: ACTIVE until overridden; WAIVED when effective is zero. */
export function deriveOverrideStatus(row: {
  is_overridden: boolean;
  effective_penalty_marks: { toString(): string };
}): LatePenaltyOverrideStatus {
  if (!row.is_overridden) return "ACTIVE";
  return parseDecimalToTenThousandths(
    row.effective_penalty_marks.toString(),
  ) === 0
    ? "WAIVED"
    : "OVERRIDDEN";
}
