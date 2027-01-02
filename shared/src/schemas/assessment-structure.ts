import { z } from "zod";

import {
  AcademicOutcome,
  ConsolidationMethod,
  RoundingMode,
} from "../enums/contracts.js";
import { isoDateTimeUtcSchema } from "./scalars.js";

/**
 * Slice 6 Step 0 assessment-structure contracts (F-51, FR-172–FR-177).
 *
 * Approved defaults: supervisor 30 / examiner document 40 / examiner
 * defence 30 = total 100, pass mark 45 (BR-18/BR-19); criteria per
 * component must sum exactly to the component maximum; grade bands
 * tile [0, total] with min inclusive / max exclusive (top band max =
 * total, inclusive) and no band may straddle the pass mark, so the
 * PASS/FAIL boundary is always a band boundary; consolidation ships
 * ARITHMETIC_MEAN only — the other enum values are rejected at config
 * time (decision 15, OD-08); rounding mode is configurable. Marks are
 * NUMERIC(10,4) strings, never floats (AGENTS.md §3.4), compared as
 * integer ten-thousandths.
 */

export const consolidationMethodSchema = z.enum(ConsolidationMethod);
export const roundingModeSchema = z.enum(RoundingMode);
export const academicOutcomeSchema = z.enum(AcademicOutcome);

/** Sanity ceiling for any single marks value on the wire. */
export const ASSESSMENT_MAX_MARKS = "1000.0000";
export const ASSESSMENT_MAX_CRITERIA_PER_COMPONENT = 50;
export const ASSESSMENT_MAX_GRADE_BANDS = 20;

export const ASSESSMENT_STRUCTURE_DEFAULTS = {
  totalMaxMarks: "100.0000",
  supervisorMaxMarks: "30.0000",
  examinerDocumentMaxMarks: "40.0000",
  examinerDefenceMaxMarks: "30.0000",
  passMarkThreshold: "45.0000",
  examinerConsolidationMethod: ConsolidationMethod.ARITHMETIC_MEAN,
  finalRoundingMode: RoundingMode.ROUND_HALF_UP_2DP,
} as const;

/** Exact NUMERIC(10,4) string in [0, 1000.0000]; compared as integers. */
export const assessmentMarksSchema = z
  .string()
  .regex(/^\d+\.\d{4}$/)
  .refine(
    (value) => marksToTenThousandths(value) <= 10_000_000,
    { message: `Must be at most ${ASSESSMENT_MAX_MARKS}.` },
  );

export function marksToTenThousandths(value: string): number {
  const [whole, fraction] = value.split(".") as [string, string];
  return Number(whole) * 10_000 + Number(fraction);
}

export const gradingCriterionDtoSchema = z
  .object({
    criterionId: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
    title: z.string().trim().min(1).max(150),
    description: z.string().trim().min(1).max(2_000).nullable().default(null),
    maxMarks: assessmentMarksSchema,
    sequenceOrder: z.number().int().min(1).max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  })
  .strict();
export type GradingCriterionDtoInput = z.infer<typeof gradingCriterionDtoSchema>;

export const gradeScaleBandDtoSchema = z
  .object({
    letterGrade: z
      .string()
      .trim()
      .transform((value) => value.toUpperCase())
      .pipe(z.string().regex(/^[A-Z][A-Z0-9+-]{0,4}$/)),
    minScore: assessmentMarksSchema,
    maxScore: assessmentMarksSchema,
    outcome: academicOutcomeSchema,
  })
  .strict();
export type GradeScaleBandDtoInput = z.infer<typeof gradeScaleBandDtoSchema>;

export interface AssessmentStructureValues {
  totalMaxMarks: string;
  supervisorMaxMarks: string;
  examinerDocumentMaxMarks: string;
  examinerDefenceMaxMarks: string;
  passMarkThreshold: string;
  examinerConsolidationMethod: ConsolidationMethod;
  supervisorCriteria: GradingCriterionDtoInput[];
  examinerDocumentCriteria: GradingCriterionDtoInput[];
  examinerDefenceCriteria: GradingCriterionDtoInput[];
  gradeScaleBands: GradeScaleBandDtoInput[];
}

export type AssessmentStructureField = keyof AssessmentStructureValues;

export interface AssessmentStructureIssue {
  field: AssessmentStructureField;
  message: string;
}

const COMPONENTS = [
  ["supervisorMaxMarks", "supervisorCriteria", "Supervisor"],
  ["examinerDocumentMaxMarks", "examinerDocumentCriteria", "Examiner document"],
  ["examinerDefenceMaxMarks", "examinerDefenceCriteria", "Examiner defence"],
] as const;

/**
 * Cross-field validation shared by the camelCase DTO and the backend
 * snake_case boundary schema (FR-173/FR-174/FR-175, decision 4/15).
 * Returns logical-field issues; each boundary maps them to its paths.
 */
export function assessmentStructureIssues(
  value: AssessmentStructureValues,
): AssessmentStructureIssue[] {
  const issues: AssessmentStructureIssue[] = [];
  const total = marksToTenThousandths(value.totalMaxMarks);
  const pass = marksToTenThousandths(value.passMarkThreshold);

  if (total <= 0) {
    issues.push({ field: "totalMaxMarks", message: "Total maximum marks must be above zero." });
  }
  let componentSum = 0;
  for (const [maxField, criteriaField, label] of COMPONENTS) {
    const max = marksToTenThousandths(value[maxField]);
    componentSum += max;
    if (max <= 0) {
      issues.push({ field: maxField, message: `${label} maximum marks must be above zero.` });
    }
    const criteria = value[criteriaField];
    const ids = new Set<string>();
    const sequences = new Set<number>();
    let criteriaSum = 0;
    for (const criterion of criteria) {
      const criterionMax = marksToTenThousandths(criterion.maxMarks);
      criteriaSum += criterionMax;
      if (criterionMax <= 0) {
        issues.push({
          field: criteriaField,
          message: `${label} criterion "${criterion.criterionId}" maximum marks must be above zero.`,
        });
      }
      const idKey = criterion.criterionId.toLowerCase();
      if (ids.has(idKey)) {
        issues.push({
          field: criteriaField,
          message: `${label} criterion ids must be unique ("${criterion.criterionId}" repeats).`,
        });
      }
      ids.add(idKey);
      if (sequences.has(criterion.sequenceOrder)) {
        issues.push({
          field: criteriaField,
          message: `${label} criterion sequence orders must be unique.`,
        });
      }
      sequences.add(criterion.sequenceOrder);
    }
    if (criteriaSum !== max) {
      issues.push({
        field: criteriaField,
        message: `${label} criterion marks must sum exactly to the component allocation.`,
      });
    }
  }
  if (componentSum !== total) {
    issues.push({
      field: "totalMaxMarks",
      message:
        "Supervisor + examiner document + examiner defence maxima must sum exactly to the total maximum marks (FR-173).",
    });
  }
  if (pass <= 0 || pass > total) {
    issues.push({
      field: "passMarkThreshold",
      message: "Pass mark threshold must be above zero and at most the total maximum marks.",
    });
  }
  if (value.examinerConsolidationMethod !== ConsolidationMethod.ARITHMETIC_MEAN) {
    issues.push({
      field: "examinerConsolidationMethod",
      message:
        "Only ARITHMETIC_MEAN consolidation is supported; WEIGHTED_PANEL and COORDINATOR_RESOLVED are not yet implemented (decision 15).",
    });
  }

  const bands = [...value.gradeScaleBands].sort(
    (a, b) => marksToTenThousandths(a.minScore) - marksToTenThousandths(b.minScore),
  );
  const letters = new Set<string>();
  let expectedMin = 0;
  bands.forEach((band, index) => {
    const min = marksToTenThousandths(band.minScore);
    const max = marksToTenThousandths(band.maxScore);
    if (letters.has(band.letterGrade)) {
      issues.push({
        field: "gradeScaleBands",
        message: `Grade band letter grades must be unique ("${band.letterGrade}" repeats).`,
      });
    }
    letters.add(band.letterGrade);
    if (min >= max) {
      issues.push({
        field: "gradeScaleBands",
        message: `Grade band "${band.letterGrade}" minimum must be below its maximum.`,
      });
    }
    if (min !== expectedMin) {
      issues.push({
        field: "gradeScaleBands",
        message:
          index === 0
            ? "Grade bands must start at 0.0000 and tile the full range without gaps or overlaps."
            : "Grade bands must tile the full range without gaps or overlaps (each minimum equals the previous maximum).",
      });
    }
    expectedMin = max;
    if (min < pass && max > pass) {
      issues.push({
        field: "gradeScaleBands",
        message: `Grade band "${band.letterGrade}" must not straddle the pass mark threshold.`,
      });
    } else if (max <= pass && band.outcome !== AcademicOutcome.FAIL) {
      issues.push({
        field: "gradeScaleBands",
        message: `Grade band "${band.letterGrade}" is below the pass mark and must have outcome FAIL.`,
      });
    } else if (min >= pass && band.outcome !== AcademicOutcome.PASS) {
      issues.push({
        field: "gradeScaleBands",
        message: `Grade band "${band.letterGrade}" is at or above the pass mark and must have outcome PASS.`,
      });
    }
  });
  if (bands.length > 0 && expectedMin !== total) {
    issues.push({
      field: "gradeScaleBands",
      message: "Grade bands must end exactly at the total maximum marks.",
    });
  }
  return issues;
}

const criteriaArraySchema = z
  .array(gradingCriterionDtoSchema)
  .min(1)
  .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT);
const bandsArraySchema = z
  .array(gradeScaleBandDtoSchema)
  .min(1)
  .max(ASSESSMENT_MAX_GRADE_BANDS);

/** Full-replacement config (FR-172); scope never client-supplied. */
export const updateAssessmentStructureRequestDtoSchema = z
  .object({
    totalMaxMarks: assessmentMarksSchema,
    supervisorMaxMarks: assessmentMarksSchema,
    examinerDocumentMaxMarks: assessmentMarksSchema,
    examinerDefenceMaxMarks: assessmentMarksSchema,
    passMarkThreshold: assessmentMarksSchema,
    examinerConsolidationMethod: consolidationMethodSchema,
    finalRoundingMode: roundingModeSchema,
    supervisorCriteria: criteriaArraySchema,
    examinerDocumentCriteria: criteriaArraySchema,
    examinerDefenceCriteria: criteriaArraySchema,
    gradeScaleBands: bandsArraySchema,
    supervisorAssessmentDueUtc: z.iso.datetime({ offset: true }).nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const issue of assessmentStructureIssues(value)) {
      ctx.addIssue({ code: "custom", path: [issue.field], message: issue.message });
    }
  });
export type UpdateAssessmentStructureRequestDtoInput = z.infer<
  typeof updateAssessmentStructureRequestDtoSchema
>;

/** Structure as read back; unconfigured = approved defaults. */
export const assessmentStructureResponseDtoSchema = z.object({
  id: z.uuid().nullable(),
  programmeId: z.uuid(),
  academicSessionId: z.uuid(),
  isConfigured: z.boolean(),
  isLocked: z.boolean(),
  totalMaxMarks: assessmentMarksSchema,
  supervisorMaxMarks: assessmentMarksSchema,
  examinerDocumentMaxMarks: assessmentMarksSchema,
  examinerDefenceMaxMarks: assessmentMarksSchema,
  passMarkThreshold: assessmentMarksSchema,
  examinerConsolidationMethod: consolidationMethodSchema,
  finalRoundingMode: roundingModeSchema,
  supervisorCriteria: criteriaArraySchema,
  examinerDocumentCriteria: criteriaArraySchema,
  examinerDefenceCriteria: criteriaArraySchema,
  gradeScaleBands: bandsArraySchema,
  supervisorAssessmentDueUtc: isoDateTimeUtcSchema.nullable(),
  updatedByCoordinatorId: z.uuid().nullable(),
  updatedAtUtc: isoDateTimeUtcSchema.nullable(),
});
export type AssessmentStructureResponseDtoInput = z.infer<
  typeof assessmentStructureResponseDtoSchema
>;
