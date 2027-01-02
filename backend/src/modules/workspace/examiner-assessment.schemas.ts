import {
  ASSESSMENT_EDIT_REASON_MAX_LENGTH,
  ASSESSMENT_EDIT_REASON_MIN_LENGTH,
  ASSESSMENT_MAX_CRITERIA_PER_COMPONENT,
  EXAMINER_CRITERION_COMMENT_MAX_LENGTH,
  EXAMINER_FEEDBACK_MAX_LENGTH,
  EXAMINER_FEEDBACK_MIN_LENGTH,
  assessmentMarksSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-52–F-55 examiner assessment boundary schemas (Slice 6 Step 4,
 * FR-178–FR-192). Strict objects: tenant/examiner/appointment scope
 * never comes from the client (session + ACTIVE appointment only,
 * SEC-13), and subtotals/total are never accepted — the server
 * computes them in integer ten-thousandths (FR-184/FR-186).
 * Scores are exact NUMERIC(10,4) strings, never floats.
 */

const criterionScoreInputSchema = z.strictObject({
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

function criterionScoresSchema(field: string) {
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

/**
 * `PUT /examiner/projects/{id}/assessment/draft` (FR-180/FR-183/
 * FR-185): partial scores/feedback autosave. Every field optional;
 * an omitted component keeps its stored draft scores, a supplied
 * component replaces them wholesale (empty array clears it).
 * Feedback may be short in draft — the 20-char floor is a submit
 * rule (F-54); null clears it.
 */
export const saveExaminerAssessmentDraftBodySchema = z.strictObject({
  document_criterion_scores: criterionScoresSchema(
    "document_criterion_scores",
  ).optional(),
  defence_criterion_scores: criterionScoresSchema(
    "defence_criterion_scores",
  ).optional(),
  formal_examination_feedback: z
    .string()
    .trim()
    .min(1)
    .max(EXAMINER_FEEDBACK_MAX_LENGTH)
    .nullable()
    .optional(),
});
export type SaveExaminerAssessmentDraftBody = z.infer<
  typeof saveExaminerAssessmentDraftBodySchema
>;

/**
 * `POST /examiner/projects/{id}/assessment/submit` (FR-187–FR-191):
 * full replacement sheet. Completeness (every structure criterion
 * scored, feedback 20–5,000) and the defence-COMPLETED gate
 * (decision 11) are service checks against the live structure;
 * `edit_reason` (10–500, FR-189) is mandatory only when editing an
 * already-submitted assessment and rejected on first submission.
 */
export const submitExaminerAssessmentBodySchema = z.strictObject({
  document_criterion_scores: criterionScoresSchema(
    "document_criterion_scores",
  ),
  defence_criterion_scores: criterionScoresSchema(
    "defence_criterion_scores",
  ),
  formal_examination_feedback: z
    .string()
    .trim()
    .min(EXAMINER_FEEDBACK_MIN_LENGTH)
    .max(EXAMINER_FEEDBACK_MAX_LENGTH),
  edit_reason: z
    .string()
    .trim()
    .min(ASSESSMENT_EDIT_REASON_MIN_LENGTH)
    .max(ASSESSMENT_EDIT_REASON_MAX_LENGTH)
    .nullable()
    .default(null),
});
export type SubmitExaminerAssessmentBody = z.infer<
  typeof submitExaminerAssessmentBodySchema
>;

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
