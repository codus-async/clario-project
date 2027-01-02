import { describe, expect, it } from "vitest";

import {
  saveExaminerAssessmentDraftBodySchema,
  submitExaminerAssessmentBodySchema,
} from "../../../modules/workspace/examiner-assessment.schemas.js";

/**
 * F-52–F-55 boundary schemas (Slice 6 Step 4): strict objects,
 * exact NUMERIC(10,4) score strings, no client-supplied scope or
 * computed totals, feedback/edit-reason bounds (F-54/FR-189).
 */

const SCORE = { criterion_id: "document-quality", awarded_score: "33.2500" };
const FEEDBACK = "Well-structured dissertation and a strong defence.";

describe("examiner assessment schemas (F-52–F-55)", () => {
  it("accepts a partial draft and defaults comments to null", () => {
    const parsed = saveExaminerAssessmentDraftBodySchema.parse({
      document_criterion_scores: [SCORE],
    });
    expect(parsed.document_criterion_scores?.[0]?.comment).toBeNull();
    expect(parsed.defence_criterion_scores).toBeUndefined();
    expect(saveExaminerAssessmentDraftBodySchema.parse({})).toEqual({});
    expect(
      saveExaminerAssessmentDraftBodySchema.parse({
        formal_examination_feedback: null,
      }).formal_examination_feedback,
    ).toBeNull();
  });

  it("accepts a complete submit sheet", () => {
    const parsed = submitExaminerAssessmentBodySchema.parse({
      document_criterion_scores: [SCORE],
      defence_criterion_scores: [
        { criterion_id: "defence-presentation", awarded_score: "24.5000" },
      ],
      formal_examination_feedback: FEEDBACK,
    });
    expect(parsed.edit_reason).toBeNull();
  });

  it("rejects floats, non-4dp and negative score strings", () => {
    for (const awarded_score of [33.25, "33.25", "-1.0000", "33.25000", "1000.0001"]) {
      expect(
        saveExaminerAssessmentDraftBodySchema.safeParse({
          document_criterion_scores: [{ ...SCORE, awarded_score }],
        }).success,
        String(awarded_score),
      ).toBe(false);
    }
  });

  it("rejects smuggled scope, totals and unknown fields", () => {
    for (const extra of [
      { institution_id: "00000000-0000-4000-8000-000000000001" },
      { examiner_user_id: "00000000-0000-4000-8000-000000000001" },
      { examiner_total_score: "57.7500" },
      { document_subtotal_score: "33.2500" },
      { status: "SUBMITTED" },
    ]) {
      expect(
        submitExaminerAssessmentBodySchema.safeParse({
          document_criterion_scores: [SCORE],
          defence_criterion_scores: [],
          formal_examination_feedback: FEEDBACK,
          ...extra,
        }).success,
      ).toBe(false);
    }
    expect(
      saveExaminerAssessmentDraftBodySchema.safeParse({
        document_criterion_scores: [{ ...SCORE, max_marks: "40.0000" }],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate criterion ids within a component", () => {
    expect(
      saveExaminerAssessmentDraftBodySchema.safeParse({
        document_criterion_scores: [SCORE, SCORE],
      }).success,
    ).toBe(false);
  });

  it("enforces feedback 20–5000 on submit, short feedback ok in draft", () => {
    expect(
      submitExaminerAssessmentBodySchema.safeParse({
        document_criterion_scores: [SCORE],
        defence_criterion_scores: [],
        formal_examination_feedback: "Too short.",
      }).success,
    ).toBe(false);
    expect(
      saveExaminerAssessmentDraftBodySchema.safeParse({
        formal_examination_feedback: "Too short.",
      }).success,
    ).toBe(true);
    expect(
      submitExaminerAssessmentBodySchema.safeParse({
        document_criterion_scores: [SCORE],
        defence_criterion_scores: [],
        formal_examination_feedback: "x".repeat(5_001),
      }).success,
    ).toBe(false);
  });

  it("enforces edit_reason 10–500 when supplied", () => {
    const base = {
      document_criterion_scores: [SCORE],
      defence_criterion_scores: [],
      formal_examination_feedback: FEEDBACK,
    };
    expect(
      submitExaminerAssessmentBodySchema.safeParse({
        ...base,
        edit_reason: "short",
      }).success,
    ).toBe(false);
    expect(
      submitExaminerAssessmentBodySchema.safeParse({
        ...base,
        edit_reason: "Corrected transcription error.",
      }).success,
    ).toBe(true);
    expect(
      submitExaminerAssessmentBodySchema.safeParse({
        ...base,
        edit_reason: "x".repeat(501),
      }).success,
    ).toBe(false);
  });
});
