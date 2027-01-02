import {
  overrideLatePenaltyRequestDtoSchema,
  updateLatePenaltyPolicyRequestDtoSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  calculateLatePenalty,
  deriveOverrideStatus,
  formatTenThousandths,
  parseDecimalToTenThousandths,
  type LatePenaltyRuleInput,
} from "../../../modules/workspace/late-penalty-calculation.js";
import {
  overrideLatePenaltyBodySchema,
  updateLatePenaltyPolicyBodySchema,
} from "../../../modules/workspace/late-penalty.schemas.js";

/**
 * F-44 boundary schemas + calculation (Slice 5 Step 7): strict
 * bodies (scope smuggling rejected, BR-03), NUMERIC(10,4) strings
 * bounded to 100.0000, enabled/mode/rate/cap consistency, grace
 * boundary, cap boundary, percentage/fixed/disabled modes, and
 * AC-F44-01 (2/day × 3 days = 6, capped at 10). Exact integer
 * ten-thousandths arithmetic — no float drift.
 */

const SCOPE_ID = "0192f2c0-0000-7000-8000-000000000001";
const JUSTIFICATION = "Verified hospital admission certificate provided";

const VALID_POLICY = {
  penalties_enabled: true,
  grace_buffer_minutes: 60,
  calculation_mode: "FLAT_MARKS_PER_DAY",
  penalty_rate_per_unit: "2.0000",
  max_penalty_cap: "10.0000",
} as const;

describe("updateLatePenaltyPolicyBodySchema", () => {
  it("accepts a valid enabled policy and a disabled advisory policy", () => {
    expect(updateLatePenaltyPolicyBodySchema.parse(VALID_POLICY)).toEqual(
      VALID_POLICY,
    );
    expect(
      updateLatePenaltyPolicyBodySchema.safeParse({
        penalties_enabled: false,
        grace_buffer_minutes: 0,
        calculation_mode: "DISABLED_ADVISORY_ONLY",
        penalty_rate_per_unit: "0.0000",
        max_penalty_cap: "0.0000",
      }).success,
    ).toBe(true);
    // Disabled with a stored rate/cap is allowed (advisory-zero until
    // re-enabled); grace at the 7-day cap is allowed.
    expect(
      updateLatePenaltyPolicyBodySchema.safeParse({
        ...VALID_POLICY,
        penalties_enabled: false,
        grace_buffer_minutes: 10_080,
      }).success,
    ).toBe(true);
  });

  it("rejects scope smuggling, float rates and out-of-bound values", () => {
    for (const body of [
      { ...VALID_POLICY, programme_id: SCOPE_ID },
      { ...VALID_POLICY, academic_session_id: SCOPE_ID },
      { ...VALID_POLICY, penalty_rate_per_unit: 2 },
      { ...VALID_POLICY, penalty_rate_per_unit: "2.5" },
      { ...VALID_POLICY, penalty_rate_per_unit: "-1.0000" },
      { ...VALID_POLICY, penalty_rate_per_unit: "100.0001" },
      { ...VALID_POLICY, max_penalty_cap: "101.0000" },
      { ...VALID_POLICY, grace_buffer_minutes: -1 },
      { ...VALID_POLICY, grace_buffer_minutes: 10_081 },
      { ...VALID_POLICY, grace_buffer_minutes: 1.5 },
      { ...VALID_POLICY, calculation_mode: "PER_HOUR" },
    ]) {
      expect(updateLatePenaltyPolicyBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });

  it("rejects enabled+DISABLED and enabled with zero rate or zero cap", () => {
    expect(
      updateLatePenaltyPolicyBodySchema.safeParse({
        ...VALID_POLICY,
        calculation_mode: "DISABLED_ADVISORY_ONLY",
      }).success,
    ).toBe(false);
    expect(
      updateLatePenaltyPolicyBodySchema.safeParse({
        ...VALID_POLICY,
        penalty_rate_per_unit: "0.0000",
      }).success,
    ).toBe(false);
    // Cap 0.0000 is not "no cap" — enabled requires cap > 0.
    expect(
      updateLatePenaltyPolicyBodySchema.safeParse({
        ...VALID_POLICY,
        max_penalty_cap: "0.0000",
      }).success,
    ).toBe(false);
  });

  it("shared camelCase DTO mirrors the same rules", () => {
    expect(
      updateLatePenaltyPolicyRequestDtoSchema.safeParse({
        penaltiesEnabled: true,
        graceBufferMinutes: 60,
        calculationMode: "FLAT_MARKS_PER_DAY",
        penaltyRatePerUnit: "2.0000",
        maxPenaltyCap: "10.0000",
      }).success,
    ).toBe(true);
    expect(
      updateLatePenaltyPolicyRequestDtoSchema.safeParse({
        penaltiesEnabled: true,
        graceBufferMinutes: 60,
        calculationMode: "DISABLED_ADVISORY_ONLY",
        penaltyRatePerUnit: "2.0000",
        maxPenaltyCap: "10.0000",
      }).success,
    ).toBe(false);
  });
});

describe("overrideLatePenaltyBodySchema", () => {
  it("accepts waive without a value and adjust with a value", () => {
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "WAIVE_COMPLETELY",
        justification: JUSTIFICATION,
      }).success,
    ).toBe(true);
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "ADJUST_VALUE",
        overridden_penalty_marks: "3.5000",
        justification: JUSTIFICATION,
      }).success,
    ).toBe(true);
  });

  it("AC-F44-03: missing/short justification is rejected", () => {
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "WAIVE_COMPLETELY",
      }).success,
    ).toBe(false);
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "WAIVE_COMPLETELY",
        justification: "short",
      }).success,
    ).toBe(false);
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "WAIVE_COMPLETELY",
        justification: "x".repeat(1001),
      }).success,
    ).toBe(false);
  });

  it("waive must not carry a value; adjust requires one", () => {
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "WAIVE_COMPLETELY",
        overridden_penalty_marks: "0.0000",
        justification: JUSTIFICATION,
      }).success,
    ).toBe(false);
    expect(
      overrideLatePenaltyBodySchema.safeParse({
        override_action: "ADJUST_VALUE",
        justification: JUSTIFICATION,
      }).success,
    ).toBe(false);
    expect(
      overrideLatePenaltyRequestDtoSchema.safeParse({
        overrideAction: "WAIVE_COMPLETELY",
        overriddenPenaltyMarks: "1.0000",
        justification: JUSTIFICATION,
      }).success,
    ).toBe(false);
  });
});

function rule(overrides: Partial<LatePenaltyRuleInput> = {}): LatePenaltyRuleInput {
  return {
    penaltiesEnabled: true,
    graceBufferMinutes: 0,
    calculationMode: "FLAT_MARKS_PER_DAY",
    penaltyRatePerUnit: "2.0000",
    maxPenaltyCap: "10.0000",
    ...overrides,
  };
}

describe("calculateLatePenalty", () => {
  it("AC-F44-01: 2 marks/day, 3 days late, capped at 10 → 6.0000", () => {
    const result = calculateLatePenalty({
      lateDurationMinutes: 3 * 1440,
      rule: rule(),
    });
    expect(result.penaltyDays).toBe(3);
    expect(result.calculatedPenaltyMarks).toBe("6.0000");
  });

  it("grace boundary: exactly at grace → zero; grace + 1 minute → 1 day", () => {
    const withGrace = rule({ graceBufferMinutes: 120 });
    expect(
      calculateLatePenalty({ lateDurationMinutes: 120, rule: withGrace })
        .calculatedPenaltyMarks,
    ).toBe("0.0000");
    const past = calculateLatePenalty({
      lateDurationMinutes: 121,
      rule: withGrace,
    });
    expect(past.penaltyMinutes).toBe(1);
    expect(past.penaltyDays).toBe(1);
    expect(past.calculatedPenaltyMarks).toBe("2.0000");
  });

  it("cap boundary: at cap stays, beyond cap is capped", () => {
    expect(
      calculateLatePenalty({ lateDurationMinutes: 5 * 1440, rule: rule() })
        .calculatedPenaltyMarks,
    ).toBe("10.0000");
    expect(
      calculateLatePenalty({ lateDurationMinutes: 30 * 1440, rule: rule() })
        .calculatedPenaltyMarks,
    ).toBe("10.0000");
  });

  it("percentage mode: rate is percent of the 100-mark scale per day", () => {
    const result = calculateLatePenalty({
      lateDurationMinutes: 2 * 1440 + 1,
      rule: rule({
        calculationMode: "PERCENTAGE_PER_DAY",
        penaltyRatePerUnit: "2.5000",
        maxPenaltyCap: "20.0000",
      }),
    });
    expect(result.penaltyDays).toBe(3);
    expect(result.calculatedPenaltyMarks).toBe("7.5000");
  });

  it("fixed flat deduction applies once, however late, still capped", () => {
    const fixed = rule({
      calculationMode: "FIXED_FLAT_DEDUCTION",
      penaltyRatePerUnit: "5.0000",
    });
    expect(
      calculateLatePenalty({ lateDurationMinutes: 1, rule: fixed })
        .calculatedPenaltyMarks,
    ).toBe("5.0000");
    expect(
      calculateLatePenalty({ lateDurationMinutes: 30 * 1440, rule: fixed })
        .calculatedPenaltyMarks,
    ).toBe("5.0000");
    expect(
      calculateLatePenalty({
        lateDurationMinutes: 30 * 1440,
        rule: rule({
          calculationMode: "FIXED_FLAT_DEDUCTION",
          penaltyRatePerUnit: "15.0000",
        }),
      }).calculatedPenaltyMarks,
    ).toBe("10.0000");
  });

  it("disabled mode, disabled flag and no rule all record zero", () => {
    for (const candidate of [
      rule({ calculationMode: "DISABLED_ADVISORY_ONLY" }),
      rule({ penaltiesEnabled: false }),
      null,
    ]) {
      expect(
        calculateLatePenalty({
          lateDurationMinutes: 10 * 1440,
          rule: candidate,
        }).calculatedPenaltyMarks,
      ).toBe("0.0000");
    }
  });

  it("exact ten-thousandths arithmetic, no float drift", () => {
    expect(parseDecimalToTenThousandths("0.0001")).toBe(1);
    expect(parseDecimalToTenThousandths("2.5")).toBe(25_000);
    expect(formatTenThousandths(60_001)).toBe("6.0001");
    const result = calculateLatePenalty({
      lateDurationMinutes: 3 * 1440,
      rule: rule({
        penaltyRatePerUnit: "0.3333",
        maxPenaltyCap: "100.0000",
      }),
    });
    expect(result.calculatedPenaltyMarks).toBe("0.9999");
  });

  it("override status vocabulary (FR-152)", () => {
    expect(
      deriveOverrideStatus({
        is_overridden: false,
        effective_penalty_marks: "6.0000",
      }),
    ).toBe("ACTIVE");
    expect(
      deriveOverrideStatus({
        is_overridden: true,
        effective_penalty_marks: "3.0000",
      }),
    ).toBe("OVERRIDDEN");
    expect(
      deriveOverrideStatus({
        is_overridden: true,
        effective_penalty_marks: "0.0000",
      }),
    ).toBe("WAIVED");
  });
});
