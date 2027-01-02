import {
  ASSESSMENT_EDIT_REASON_MAX_LENGTH,
  ASSESSMENT_EDIT_REASON_MIN_LENGTH,
  ASSESSMENT_MAX_CRITERIA_PER_COMPONENT,
  EXAMINER_CRITERION_COMMENT_MAX_LENGTH,
  assessmentMarksSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * Shared assessment boundary schemas (Slice 6 Steps 4–5): the
 * criterion-score input/stored shapes and edit-reason rule are
 * identical for examiner (F-52–F-55) and supervisor (F-56/F-39)
 * assessments, so both surfaces build on these instead of parallel
 * copies. Strict objects: tenant/assessor scope never comes from
 * the client, and subtotals/totals are never accepted — the server
 * computes them in integer ten-thousandths. Scores are exact
 * NUMERIC(10,4) strings, never floats.
 */

export const criterionScoreInputSchema = z.strictObject({
  criterion_id: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
  awarded_score: assessmentMarksSchema,
  comment: z
    .string()
    .trim()
    .min(1)
    .max(EXAMINER_CRITERION_COMMENT_MAX_LENGTH)
    .nullable()
    .default(null),
});
export type CriterionScoreInput = z.infer<typeof criterionScoreInputSchema>;

export function criterionScoresSchema(field: string) {
  return z
    .array(criterionScoreInputSchema)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT)
    .superRefine((scores, ctx) => {
      const seen = new Set<string>();
      for (const score of scores) {
        if (seen.has(score.criterion_id)) {
          ctx.addIssue({
            code: "custom",
            message: `${field} contains duplicate criterion_id "${score.criterion_id}".`,
          });
        }
        seen.add(score.criterion_id);
      }
    });
}

/** Edit reason (FR-189/FR-197): mandatory only when editing submitted. */
export const assessmentEditReasonSchema = z
  .string()
  .trim()
  .min(ASSESSMENT_EDIT_REASON_MIN_LENGTH)
  .max(ASSESSMENT_EDIT_REASON_MAX_LENGTH)
  .nullable()
  .default(null);

/** Stored JSONB criterion score (snapshot incl. max at scoring time). */
export const storedCriterionScoreSchema = z.strictObject({
  criterion_id: z.string().min(1).max(64),
  awarded_score: assessmentMarksSchema,
  max_marks: assessmentMarksSchema,
  comment: z
    .string()
    .max(EXAMINER_CRITERION_COMMENT_MAX_LENGTH)
    .nullable(),
});
export const storedCriterionScoresSchema = z
  .array(storedCriterionScoreSchema)
  .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT);
export type StoredCriterionScore = z.infer<
  typeof storedCriterionScoreSchema
>;
