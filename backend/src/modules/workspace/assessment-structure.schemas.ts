import {
  ASSESSMENT_MAX_CRITERIA_PER_COMPONENT,
  ASSESSMENT_MAX_GRADE_BANDS,
  academicOutcomeSchema,
  assessmentMarksSchema,
  assessmentStructureIssues,
  consolidationMethodSchema,
  roundingModeSchema,
  type AssessmentStructureField,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-51 assessment-structure boundary schemas (Slice 6 Step 0).
 * Snake_case mirror of the shared DTOs; strict objects reject
 * smuggled scope fields (BR-03 — programme/session come from the
 * coordinator appointment only) and unknown JSONB keys, since the
 * database accepts any JSON and this contract is the only guard.
 * Cross-field rules (component/criteria sums, band tiling,
 * ARITHMETIC_MEAN only) come from the shared validator so the wire
 * and DTO contracts cannot drift.
 */

const criterionSchema = z
  .object({
    criterion_id: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    title: z.string().trim().min(1).max(150),
    description: z.string().trim().min(1).max(2_000).nullable().default(null),
    max_marks: assessmentMarksSchema,
    sequence_order: z
      .number()
      .int()
      .min(1)
      .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  })
  .strict();
export type AssessmentCriterionBody = z.infer<typeof criterionSchema>;

const gradeBandSchema = z
  .object({
    letter_grade: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(/^[A-Z][A-Z0-9+-]{0,4}$/)),
    min_score: assessmentMarksSchema,
    max_score: assessmentMarksSchema,
    outcome: academicOutcomeSchema,
  })
  .strict();
export type GradeScaleBandBody = z.infer<typeof gradeBandSchema>;

const FIELD_PATHS: Record<AssessmentStructureField, string> = {
  totalMaxMarks: "total_max_marks",
  supervisorMaxMarks: "supervisor_max_marks",
  examinerDocumentMaxMarks: "examiner_document_max_marks",
  examinerDefenceMaxMarks: "examiner_defence_max_marks",
  passMarkThreshold: "pass_mark_threshold",
  examinerConsolidationMethod: "examiner_consolidation_method",
  supervisorCriteria: "supervisor_criteria",
  examinerDocumentCriteria: "examiner_document_criteria",
  examinerDefenceCriteria: "examiner_defence_criteria",
  gradeScaleBands: "grade_scale_bands",
};

function toCriterion(body: AssessmentCriterionBody) {
  return {
    criterionId: body.criterion_id,
    title: body.title,
    description: body.description,
    maxMarks: body.max_marks,
    sequenceOrder: body.sequence_order,
  };
}

/** `PUT /coordinator/assessment-structure` full replacement (FR-172). */
export const updateAssessmentStructureBodySchema = z
  .object({
    total_max_marks: assessmentMarksSchema,
    supervisor_max_marks: assessmentMarksSchema,
    examiner_document_max_marks: assessmentMarksSchema,
    examiner_defence_max_marks: assessmentMarksSchema,
    pass_mark_threshold: assessmentMarksSchema,
    examiner_consolidation_method: consolidationMethodSchema,
    final_rounding_mode: roundingModeSchema,
    supervisor_criteria: z
      .array(criterionSchema)
      .min(1)
      .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
    examiner_document_criteria: z
      .array(criterionSchema)
      .min(1)
      .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
    examiner_defence_criteria: z
      .array(criterionSchema)
      .min(1)
      .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
    grade_scale_bands: z
      .array(gradeBandSchema)
      .min(1)
      .max(ASSESSMENT_MAX_GRADE_BANDS),
    supervisor_assessment_due_utc: z
      .iso.datetime({ offset: true })
      .nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const issues = assessmentStructureIssues({
      totalMaxMarks: value.total_max_marks,
      supervisorMaxMarks: value.supervisor_max_marks,
      examinerDocumentMaxMarks: value.examiner_document_max_marks,
      examinerDefenceMaxMarks: value.examiner_defence_max_marks,
      passMarkThreshold: value.pass_mark_threshold,
      examinerConsolidationMethod: value.examiner_consolidation_method,
      supervisorCriteria: value.supervisor_criteria.map(toCriterion),
      examinerDocumentCriteria:
        value.examiner_document_criteria.map(toCriterion),
      examinerDefenceCriteria: value.examiner_defence_criteria.map(toCriterion),
      gradeScaleBands: value.grade_scale_bands.map((band) => ({
        letterGrade: band.letter_grade,
        minScore: band.min_score,
        maxScore: band.max_score,
        outcome: band.outcome,
      })),
    });
    for (const issue of issues) {
      ctx.addIssue({
        code: "custom",
        path: [FIELD_PATHS[issue.field]],
        message: issue.message,
      });
    }
  });
export type UpdateAssessmentStructureBody = z.infer<
  typeof updateAssessmentStructureBodySchema
>;

/** Stored JSONB shapes — identical to the wire, re-validated on read. */
export const storedCriteriaSchema = z
  .array(criterionSchema)
  .min(1)
  .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT);
export const storedGradeBandsSchema = z
  .array(gradeBandSchema)
  .min(1)
  .max(ASSESSMENT_MAX_GRADE_BANDS);
