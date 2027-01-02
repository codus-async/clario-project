import {
  EXAMINER_FEEDBACK_MAX_LENGTH,
  EXAMINER_FEEDBACK_MIN_LENGTH,
} from "@clario/shared-contracts";
import { z } from "zod";

import {
  assessmentEditReasonSchema,
  criterionScoresSchema,
} from "./assessment.schemas.js";

export {
  storedCriterionScoreSchema,
  storedCriterionScoresSchema,
  type CriterionScoreInput,
  type StoredCriterionScore,
} from "./assessment.schemas.js";

/**
 * F-52–F-55 examiner assessment boundary schemas (Slice 6 Step 4,
 * FR-178–FR-192), built on the shared assessment schemas
 * (Steps 4–5). Strict objects: tenant/examiner/appointment scope
 * never comes from the client (session + ACTIVE appointment only,
 * SEC-13), and subtotals/total are never accepted — the server
 * computes them in integer ten-thousandths (FR-184/FR-186).
 * Scores are exact NUMERIC(10,4) strings, never floats.
 */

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
  edit_reason: assessmentEditReasonSchema,
});
export type SubmitExaminerAssessmentBody = z.infer<
  typeof submitExaminerAssessmentBodySchema
>;
