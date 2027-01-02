import {
  supervisorAssessmentDtoSchema,
  supervisorAssessmentsDtoSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  saveSupervisorAssessmentDraftBodySchema,
  submitSupervisorAssessmentBodySchema,
  supervisorStudentAssessmentParamsSchema,
} from "../../../modules/workspace/supervisor-assessment.schemas.js";

/**
 * Slice 6 Step 5 boundary pins (F-56/F-39): strict bodies — client
 * totals, tenant/supervisor scope and examiner fields are rejected;
 * feedback bounds are the F-56 15–3,000 submit rule; shared DTOs
 * pin the blindness surface (no examiner scores/penalties).
 */

const FEEDBACK = "Consistent engagement throughout supervision.";

describe("supervisor assessment schemas (F-56/F-39)", () => {
  it("draft accepts partial scores/feedback and empty body", () => {
    expect(saveSupervisorAssessmentDraftBodySchema.parse({})).toEqual({});
    expect(
      saveSupervisorAssessmentDraftBodySchema.parse({
        criterion_scores: [
          { criterion_id: "performance", awarded_score: "17.5000" },
        ],
        qualitative_feedback: "short",
      }),
    ).toMatchObject({ qualitative_feedback: "short" });
    expect(
      saveSupervisorAssessmentDraftBodySchema.parse({
        criterion_scores: [],
        qualitative_feedback: null,
      }),
    ).toEqual({ criterion_scores: [], qualitative_feedback: null });
  });

  it("draft rejects client totals, scope fields and examiner fields", () => {
    for (const body of [
      { supervisor_total_score: "26.0000" },
      { total_score: "26.0000" },
      { institution_id: "00000000-0000-4000-8000-000000000001" },
      { supervisor_user_id: "00000000-0000-4000-8000-000000000001" },
      { student_registration_id: "00000000-0000-4000-8000-000000000001" },
      { examiner_total_score: "61.0000" },
      { late_penalty: "1.0000" },
    ]) {
      expect(
        saveSupervisorAssessmentDraftBodySchema.safeParse(body).success,
        JSON.stringify(body),
      ).toBe(false);
    }
  });

  it("scores are exact NUMERIC strings, never floats, duplicates rejected", () => {
    expect(
      saveSupervisorAssessmentDraftBodySchema.safeParse({
        criterion_scores: [
          { criterion_id: "performance", awarded_score: 17.5 },
        ],
      }).success,
    ).toBe(false);
    expect(
      saveSupervisorAssessmentDraftBodySchema.safeParse({
        criterion_scores: [
          { criterion_id: "performance", awarded_score: "17.50000" },
        ],
      }).success,
    ).toBe(false);
    expect(
      saveSupervisorAssessmentDraftBodySchema.safeParse({
        criterion_scores: [
          { criterion_id: "performance", awarded_score: "1.0000" },
          { criterion_id: "performance", awarded_score: "2.0000" },
        ],
      }).success,
    ).toBe(false);
  });

  it("submit requires full sheet shape + feedback 15–3,000 (F-56 §D)", () => {
    const valid = {
      criterion_scores: [
        { criterion_id: "performance", awarded_score: "17.5000" },
        { criterion_id: "interaction", awarded_score: "8.5000" },
      ],
      qualitative_feedback: FEEDBACK,
    };
    expect(submitSupervisorAssessmentBodySchema.parse(valid)).toMatchObject({
      edit_reason: null,
    });
    expect(
      submitSupervisorAssessmentBodySchema.safeParse({
        ...valid,
        qualitative_feedback: "too short",
      }).success,
    ).toBe(false);
    expect(
      submitSupervisorAssessmentBodySchema.safeParse({
        ...valid,
        qualitative_feedback: "x".repeat(3_001),
      }).success,
    ).toBe(false);
    expect(
      submitSupervisorAssessmentBodySchema.safeParse({
        criterion_scores: valid.criterion_scores,
      }).success,
    ).toBe(false);
    expect(
      submitSupervisorAssessmentBodySchema.safeParse({
        ...valid,
        supervisor_total_score: "26.0000",
      }).success,
    ).toBe(false);
  });

  it("edit_reason bounds 10–500 when present (FR-197)", () => {
    const base = {
      criterion_scores: [
        { criterion_id: "performance", awarded_score: "17.5000" },
      ],
      qualitative_feedback: FEEDBACK,
    };
    expect(
      submitSupervisorAssessmentBodySchema.safeParse({
        ...base,
        edit_reason: "short",
      }).success,
    ).toBe(false);
    expect(
      submitSupervisorAssessmentBodySchema.safeParse({
        ...base,
        edit_reason: "Correcting a transcription error.",
      }).success,
    ).toBe(true);
  });

  it("params are strict UUIDs", () => {
    const id = "00000000-0000-4000-8000-000000000001";
    expect(
      supervisorStudentAssessmentParamsSchema.parse({
        project_id: id,
        student_user_id: id,
      }),
    ).toEqual({ project_id: id, student_user_id: id });
    expect(
      supervisorStudentAssessmentParamsSchema.safeParse({
        project_id: "123",
        student_user_id: id,
      }).success,
    ).toBe(false);
    expect(
      supervisorStudentAssessmentParamsSchema.safeParse({
        project_id: id,
        student_user_id: id,
        institution_id: id,
      }).success,
    ).toBe(false);
  });

  it("shared DTOs reject examiner/penalty fields (BR-17 pin)", () => {
    const sheet = {
      assessment_id: null,
      project_id: "00000000-0000-4000-8000-000000000001",
      student_registration_id: "00000000-0000-4000-8000-000000000002",
      student_user_id: "00000000-0000-4000-8000-000000000003",
      student_full_name: "Student One",
      matriculation_number: "MAT/001",
      is_designated_submitter: false,
      supervisor_user_id: null,
      status: "PENDING",
      criterion_scores: [],
      supervisor_total_score: "0.0000",
      supervisor_max_marks: "30.0000",
      qualitative_feedback: null,
      revision_number: 1,
      edit_reason: null,
      result_approval_status: "INCOMPLETE_ASSESSMENTS",
      submitted_at: null,
      last_edited_at: null,
      updated_at: null,
    };
    expect(supervisorAssessmentDtoSchema.parse(sheet)).toEqual(sheet);
    for (const extra of [
      { examiner_total_score: "61.0000" },
      { late_penalty_marks: "1.0000" },
      { formal_examination_feedback: "secret" },
    ]) {
      expect(
        supervisorAssessmentDtoSchema.safeParse({ ...sheet, ...extra })
          .success,
      ).toBe(false);
    }
    expect(
      supervisorAssessmentsDtoSchema.safeParse({
        project_id: sheet.project_id,
        project_type: "INDIVIDUAL",
        lifecycle_status: "UNDER_EXAMINATION",
        result_approval_status: "INCOMPLETE_ASSESSMENTS",
        assessment_structure: {
          is_configured: true,
          is_locked: false,
          supervisor_max_marks: "30.0000",
          supervisor_criteria: [
            {
              criterion_id: "performance",
              title: "Performance",
              description: null,
              max_marks: "30.0000",
              sequence_order: 1,
            },
          ],
          supervisor_assessment_due_utc: null,
          examiner_document_criteria: [],
        },
        student_count: 1,
        submitted_count: 0,
        is_overdue: false,
        assessments: [sheet],
      }).success,
    ).toBe(false);
  });
});
