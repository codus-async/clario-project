import {
  SUPERVISOR_FEEDBACK_MAX_LENGTH,
  SUPERVISOR_FEEDBACK_MIN_LENGTH,
} from "@clario/shared-contracts";
import { z } from "zod";

import {
  assessmentEditReasonSchema,
  criterionScoresSchema,
} from "./assessment.schemas.js";

export type {
  CriterionScoreInput,
  StoredCriterionScore,
} from "./assessment.schemas.js";

/**
 * F-56/F-39 supervisor performance assessment boundary schemas
 * (Slice 6 Step 5, FR-129–FR-132, FR-193–FR-198), built on the
 * shared assessment schemas (Steps 4–5). Strict objects:
 * tenant/supervisor/student-registration scope never comes from
 * the client (session + ACTIVE supervision history + roster only,
 * SEC-12), and the total is never accepted — the server computes
 * it in integer ten-thousandths. Scores are exact NUMERIC(10,4)
 * strings, never floats.
 */

export const supervisorProjectParamsSchema = z
  .object({ project_id: z.uuid() })
  .strict();
export type SupervisorProjectParams = z.infer<
  typeof supervisorProjectParamsSchema
>;

export const supervisorStudentAssessmentParamsSchema = z
  .object({
    project_id: z.uuid(),
    student_user_id: z.uuid(),
  })
  .strict();
export type SupervisorStudentAssessmentParams = z.infer<
  typeof supervisorStudentAssessmentParamsSchema
>;

/**
 * `PUT /supervisor/projects/{id}/students/{student_user_id}/
 * assessment/draft` (FR-193/FR-194): partial scores/feedback
 * autosave for ONE student. Every field optional; omitted
 * criterion_scores keep the stored draft scores, a supplied array
 * replaces them wholesale (empty array clears it). Feedback may
 * be short in draft — the 15-char floor is a submit rule (F-56
 * §D); null clears it.
 */
export const saveSupervisorAssessmentDraftBodySchema = z.strictObject({
  criterion_scores: criterionScoresSchema("criterion_scores").optional(),
  qualitative_feedback: z
    .string()
    .trim()
    .min(1)
    .max(SUPERVISOR_FEEDBACK_MAX_LENGTH)
    .nullable()
    .optional(),
});
export type SaveSupervisorAssessmentDraftBody = z.infer<
  typeof saveSupervisorAssessmentDraftBodySchema
>;

/**
 * `POST /supervisor/projects/{id}/students/{student_user_id}/
 * assessment/submit` (FR-196/FR-197): full replacement sheet for
 * ONE student. Completeness (every structure criterion scored,
 * feedback 15–3,000) is a service check against the live
 * structure; `edit_reason` (10–500, FR-197) is mandatory only
 * when editing an already-submitted assessment and rejected on
 * first submission.
 */
export const submitSupervisorAssessmentBodySchema = z.strictObject({
  criterion_scores: criterionScoresSchema("criterion_scores"),
  qualitative_feedback: z
    .string()
    .trim()
    .min(SUPERVISOR_FEEDBACK_MIN_LENGTH)
    .max(SUPERVISOR_FEEDBACK_MAX_LENGTH),
  edit_reason: assessmentEditReasonSchema,
});
export type SubmitSupervisorAssessmentBody = z.infer<
  typeof submitSupervisorAssessmentBodySchema
>;
