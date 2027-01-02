import {
  updateAssessmentStructureRequestDtoSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import { updateAssessmentStructureBodySchema } from "../../../modules/workspace/assessment-structure.schemas.js";

/**
 * F-51 boundary schemas (Slice 6 Step 0): strict bodies (scope
 * smuggling rejected, BR-03), NUMERIC(10,4) strings, component and
 * criteria sums (FR-173/FR-174, AC-F51-02), grade-band tiling with
 * pass-mark boundary (FR-175, decision 4), ARITHMETIC_MEAN only
 * (decision 15), rounding modes, optional supervisor due date.
 */

function criterion(id: string, max: string, sequence = 1) {
  return {
    criterion_id: id,
    title: `Criterion ${id}`,
    max_marks: max,
    sequence_order: sequence,
  };
}

const VALID = {
  total_max_marks: "100.0000",
  supervisor_max_marks: "30.0000",
  examiner_document_max_marks: "40.0000",
  examiner_defence_max_marks: "30.0000",
  pass_mark_threshold: "45.0000",
  examiner_consolidation_method: "ARITHMETIC_MEAN",
  final_rounding_mode: "ROUND_HALF_UP_2DP",
  supervisor_criteria: [criterion("sup-1", "30.0000")],
  examiner_document_criteria: [
    criterion("doc-1", "25.0000", 1),
    criterion("doc-2", "15.0000", 2),
  ],
  examiner_defence_criteria: [criterion("def-1", "30.0000")],
  grade_scale_bands: [
    { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "FAIL" },
    { letter_grade: "D", min_score: "45.0000", max_score: "50.0000", outcome: "PASS" },
    { letter_grade: "A", min_score: "50.0000", max_score: "100.0000", outcome: "PASS" },
  ],
  supervisor_assessment_due_utc: null,
} as const;

function paths(input: unknown): string[] {
  const parsed = updateAssessmentStructureBodySchema.safeParse(input);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => issue.path.join("."));
}

describe("updateAssessmentStructureBodySchema", () => {
  it("accepts the default 30/40/30 structure (AC-F51-01) and normalises description", () => {
    const parsed = updateAssessmentStructureBodySchema.parse(VALID);
    expect(parsed.supervisor_criteria[0]?.description).toBeNull();
    expect(parsed.grade_scale_bands).toHaveLength(3);
  });

  it("accepts a due date with offset and every rounding mode", () => {
    for (const mode of ["ROUND_HALF_UP_2DP", "ROUND_HALF_UP_INTEGER", "NONE_EXACT"]) {
      expect(
        updateAssessmentStructureBodySchema.safeParse({
          ...VALID,
          final_rounding_mode: mode,
          supervisor_assessment_due_utc: "2027-06-01T23:59:00+01:00",
        }).success,
        mode,
      ).toBe(true);
    }
  });

  it("rejects criteria that do not sum to the component allocation (AC-F51-02)", () => {
    expect(
      paths({
        ...VALID,
        examiner_document_criteria: [criterion("doc-1", "35.0000")],
      }),
    ).toContain("examiner_document_criteria");
  });

  it("rejects components that do not sum to the total (FR-173)", () => {
    expect(paths({ ...VALID, total_max_marks: "90.0000" })).toContain(
      "total_max_marks",
    );
  });

  it("rejects zero components, zero criteria and pass mark above total", () => {
    expect(
      paths({
        ...VALID,
        supervisor_max_marks: "0.0000",
        supervisor_criteria: [criterion("sup-1", "0.0000")],
        examiner_document_max_marks: "70.0000",
        examiner_document_criteria: [criterion("doc-1", "70.0000")],
      }),
    ).toContain("supervisor_max_marks");
    expect(paths({ ...VALID, pass_mark_threshold: "100.0001" })).toContain(
      "pass_mark_threshold",
    );
    expect(paths({ ...VALID, pass_mark_threshold: "0.0000" })).toContain(
      "pass_mark_threshold",
    );
  });

  it("rejects duplicate criterion ids and sequence orders", () => {
    expect(
      paths({
        ...VALID,
        examiner_document_criteria: [
          criterion("doc-1", "20.0000", 1),
          criterion("DOC-1", "20.0000", 1),
        ],
      }),
    ).toContain("examiner_document_criteria");
  });

  it("rejects grade bands with gaps, overlaps, wrong ends or duplicates", () => {
    const gap = [
      { letter_grade: "F", min_score: "0.0000", max_score: "40.0000", outcome: "FAIL" },
      { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: "PASS" },
    ];
    expect(paths({ ...VALID, grade_scale_bands: gap })).toContain("grade_scale_bands");
    const overlap = [
      { letter_grade: "F", min_score: "0.0000", max_score: "50.0000", outcome: "FAIL" },
      { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: "PASS" },
    ];
    // 0–50 straddles the 45 pass mark as well as overlapping.
    expect(paths({ ...VALID, grade_scale_bands: overlap })).toContain("grade_scale_bands");
    const short = [
      { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "FAIL" },
      { letter_grade: "A", min_score: "45.0000", max_score: "90.0000", outcome: "PASS" },
    ];
    expect(paths({ ...VALID, grade_scale_bands: short })).toContain("grade_scale_bands");
    const duplicate = [
      { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "FAIL" },
      { letter_grade: "f", min_score: "45.0000", max_score: "100.0000", outcome: "PASS" },
    ];
    expect(paths({ ...VALID, grade_scale_bands: duplicate })).toContain("grade_scale_bands");
  });

  it("rejects bands straddling the pass mark or with inconsistent outcomes", () => {
    const straddle = [
      { letter_grade: "F", min_score: "0.0000", max_score: "40.0000", outcome: "FAIL" },
      { letter_grade: "D", min_score: "40.0000", max_score: "50.0000", outcome: "PASS" },
      { letter_grade: "A", min_score: "50.0000", max_score: "100.0000", outcome: "PASS" },
    ];
    expect(paths({ ...VALID, grade_scale_bands: straddle })).toContain("grade_scale_bands");
    const wrongOutcome = [
      { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "PASS" },
      { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: "FAIL" },
    ];
    expect(paths({ ...VALID, grade_scale_bands: wrongOutcome })).toContain("grade_scale_bands");
  });

  it("rejects non-mean consolidation methods (decision 15)", () => {
    for (const method of ["WEIGHTED_PANEL", "COORDINATOR_RESOLVED"]) {
      expect(
        paths({ ...VALID, examiner_consolidation_method: method }),
        method,
      ).toContain("examiner_consolidation_method");
    }
  });

  it("rejects scope smuggling, unknown JSONB keys and float marks", () => {
    expect(paths({ ...VALID, programme_id: "x" })).not.toEqual([]);
    expect(
      paths({
        ...VALID,
        supervisor_criteria: [{ ...criterion("sup-1", "30.0000"), weight: 1 }],
      }),
    ).not.toEqual([]);
    expect(paths({ ...VALID, supervisor_max_marks: 30 })).toContain(
      "supervisor_max_marks",
    );
    expect(paths({ ...VALID, supervisor_max_marks: "30.00" })).toContain(
      "supervisor_max_marks",
    );
    expect(paths({ ...VALID, supervisor_max_marks: "1000.0001" })).toContain(
      "supervisor_max_marks",
    );
  });

  it("shared DTO schema enforces the same cross-field rules", () => {
    const dto = {
      totalMaxMarks: "100.0000",
      supervisorMaxMarks: "30.0000",
      examinerDocumentMaxMarks: "40.0000",
      examinerDefenceMaxMarks: "30.0000",
      passMarkThreshold: "45.0000",
      examinerConsolidationMethod: "WEIGHTED_PANEL",
      finalRoundingMode: "ROUND_HALF_UP_2DP",
      supervisorCriteria: [
        { criterionId: "s", title: "S", maxMarks: "30.0000", sequenceOrder: 1 },
      ],
      examinerDocumentCriteria: [
        { criterionId: "d", title: "D", maxMarks: "40.0000", sequenceOrder: 1 },
      ],
      examinerDefenceCriteria: [
        { criterionId: "f", title: "F", maxMarks: "30.0000", sequenceOrder: 1 },
      ],
      gradeScaleBands: [
        { letterGrade: "F", minScore: "0.0000", maxScore: "45.0000", outcome: "FAIL" },
        { letterGrade: "A", minScore: "45.0000", maxScore: "100.0000", outcome: "PASS" },
      ],
      supervisorAssessmentDueUtc: null,
    };
    expect(updateAssessmentStructureRequestDtoSchema.safeParse(dto).success).toBe(false);
    expect(
      updateAssessmentStructureRequestDtoSchema.safeParse({
        ...dto,
        examinerConsolidationMethod: "ARITHMETIC_MEAN",
      }).success,
    ).toBe(true);
  });
});
