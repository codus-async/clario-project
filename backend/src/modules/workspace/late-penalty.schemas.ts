import {
  LATE_PENALTY_GRACE_BUFFER_MAX_MINUTES,
  LATE_PENALTY_OVERRIDE_JUSTIFICATION_MAX_LENGTH,
  LATE_PENALTY_OVERRIDE_JUSTIFICATION_MIN_LENGTH,
  LatePenaltyCalculationMode,
  latePenaltyCalculationModeSchema,
  latePenaltyMarksSchema,
  latePenaltyOverrideActionSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-44 late-penalty boundary schemas (Slice 5 Step 7). Snake_case
 * mirror of the shared DTOs. Scope (programme/session/tenant) is
 * never accepted from the client (BR-03) — the coordinator
 * appointment resolves it, so strict objects reject smuggled scope
 * fields. Rates/caps/marks are NUMERIC(10,4) strings bounded to
 * 100.0000, never floats (AGENTS.md §3.4).
 *
 * Consistency decisions (flagged in the Step 7 report):
 * `penalties_enabled=true` + `DISABLED_ADVISORY_ONLY` is rejected as
 * inconsistent rather than silently normalised; an enabled
 * non-disabled mode requires rate > 0 and cap > 0 (cap 0.0000 is
 * not "no cap" — it would silently zero every penalty). A disabled
 * mode or `penalties_enabled=false` calculates advisory-zero
 * whatever rate/cap/grace are stored.
 */

export const coordinatorLatePenaltyParamsSchema = z
  .object({ penalty_id: z.uuid() })
  .strict();
export type CoordinatorLatePenaltyParams = z.infer<
  typeof coordinatorLatePenaltyParamsSchema
>;

function isPositiveMarks(value: string): boolean {
  return /[1-9]/.test(value);
}

/** `PUT /coordinator/late-penalty-policy` full replacement (FR-148). */
export const updateLatePenaltyPolicyBodySchema = z
  .object({
    penalties_enabled: z.boolean(),
    grace_buffer_minutes: z
      .number()
      .int()
      .min(0)
      .max(LATE_PENALTY_GRACE_BUFFER_MAX_MINUTES),
    calculation_mode: latePenaltyCalculationModeSchema,
    penalty_rate_per_unit: latePenaltyMarksSchema,
    max_penalty_cap: latePenaltyMarksSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.penalties_enabled &&
      value.calculation_mode ===
        LatePenaltyCalculationMode.DISABLED_ADVISORY_ONLY
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["calculation_mode"],
        message:
          "Penalties cannot be enabled with DISABLED_ADVISORY_ONLY mode.",
      });
      return;
    }
    if (value.penalties_enabled) {
      if (!isPositiveMarks(value.penalty_rate_per_unit)) {
        ctx.addIssue({
          code: "custom",
          path: ["penalty_rate_per_unit"],
          message: "An enabled penalty mode requires a rate above zero.",
        });
      }
      if (!isPositiveMarks(value.max_penalty_cap)) {
        ctx.addIssue({
          code: "custom",
          path: ["max_penalty_cap"],
          message:
            "An enabled penalty mode requires a maximum cap above zero.",
        });
      }
    }
  });
export type UpdateLatePenaltyPolicyBody = z.infer<
  typeof updateLatePenaltyPolicyBodySchema
>;

/**
 * `POST /coordinator/late-penalties/{penalty_id}/override` (FR-150):
 * ADJUST_VALUE requires a value (the service bounds it to the
 * calculated penalty); WAIVE_COMPLETELY forces zero and must not
 * carry a value at all — rejected strict, even "0.0000".
 * Justification 10–1,000 chars is mandatory (AC-F44-03).
 */
export const overrideLatePenaltyBodySchema = z
  .object({
    override_action: latePenaltyOverrideActionSchema,
    overridden_penalty_marks: latePenaltyMarksSchema.optional(),
    justification: z
      .string()
      .trim()
      .min(LATE_PENALTY_OVERRIDE_JUSTIFICATION_MIN_LENGTH)
      .max(LATE_PENALTY_OVERRIDE_JUSTIFICATION_MAX_LENGTH),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.override_action === "ADJUST_VALUE" &&
      value.overridden_penalty_marks === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["overridden_penalty_marks"],
        message: "ADJUST_VALUE requires overridden_penalty_marks.",
      });
    }
    if (
      value.override_action === "WAIVE_COMPLETELY" &&
      value.overridden_penalty_marks !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["overridden_penalty_marks"],
        message: "WAIVE_COMPLETELY forces zero and must not carry a value.",
      });
    }
  });
export type OverrideLatePenaltyBody = z.infer<
  typeof overrideLatePenaltyBodySchema
>;
