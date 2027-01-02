import {
  approveResultsResultDtoSchema,
  publishResultsResultDtoSchema,
  studentCompletionStatusDtoSchema,
  studentResultBreakdownDtoSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  approveResultsBodySchema,
  publishResultsBodySchema,
} from "../../../modules/coordinator/schemas/results-publication.schemas.js";
import { studentProjectParamsSchema } from "../../../modules/workspace/student-result.schemas.js";

const ID = "11111111-1111-4111-8111-111111111111";
const ID2 = "22222222-2222-4222-8222-222222222222";

/** F-59–F-62 boundary contracts (Slice 6 Step 7). */
describe("results publication schemas", () => {
  it("accepts bulk project_ids and rejects scope smuggling/duplicates", () => {
    expect(
      approveResultsBodySchema.parse({ project_ids: [ID, ID2] }),
    ).toEqual({ project_ids: [ID, ID2] });
    expect(
      publishResultsBodySchema.safeParse({ project_ids: [ID] }).success,
    ).toBe(true);
    for (const body of [
      { project_ids: [] },
      { project_ids: [ID, ID] },
      { project_ids: ["not-a-uuid"] },
      { project_ids: [ID], programme_id: ID2 },
      { project_ids: [ID], institution_id: ID2 },
      { project_ids: [ID], academic_session_id: ID2 },
      {},
    ]) {
      expect(approveResultsBodySchema.safeParse(body).success).toBe(false);
      expect(publishResultsBodySchema.safeParse(body).success).toBe(false);
    }
  });

  it("student params accept only project_id (no student addressing)", () => {
    expect(studentProjectParamsSchema.parse({ project_id: ID })).toEqual({
      project_id: ID,
    });
    expect(
      studentProjectParamsSchema.safeParse({
        project_id: ID,
        student_user_id: ID2,
      }).success,
    ).toBe(false);
  });

  it("shared DTOs are strict and examiner labels anonymised", () => {
    const student = {
      student_registration_id: ID,
      student_user_id: ID2,
      final_rounded_score: "85.00",
      letter_grade: "A",
      academic_outcome: "PASS",
    };
    expect(
      approveResultsResultDtoSchema.safeParse({
        programme_id: ID,
        academic_session_id: ID2,
        approved_count: 1,
        items: [
          {
            project_id: ID,
            lifecycle_status: "RESULTS_APPROVED",
            result_approval_status: "APPROVED_READY_FOR_PUBLICATION",
            approved_at: "2027-06-15T13:30:00.000Z",
            student_count: 1,
            students: [student],
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      publishResultsResultDtoSchema.safeParse({
        programme_id: ID,
        academic_session_id: ID2,
        published_count: 1,
        items: [
          {
            project_id: ID,
            lifecycle_status: "COMPLETED",
            result_approval_status: "PUBLISHED",
            published_at: "2027-06-15T13:30:00.000Z",
            student_count: 1,
            students: [{ ...student, academic_outcome: "FAIL" }],
          },
        ],
        programme_completeness: {
          total_projects: 2,
          published_projects: 1,
          unpublished_projects: 1,
          is_complete: false,
          warning: "1 project(s) not yet published",
        },
      }).success,
    ).toBe(true);
    // Breakdown: examiner identity fields are unrepresentable.
    const breakdown = {
      project_id: ID,
      project_type: "GROUP",
      group_id: ID2,
      group_code: "GRP-1",
      approved_topic_title: "Topic",
      student_registration_id: ID,
      student_user_id: ID2,
      matriculation_number: "MAT/001",
      lifecycle_status: "COMPLETED",
      result_approval_status: "PUBLISHED",
      published_at: "2027-06-15T13:30:00.000Z",
      supervisor: {
        supervisor_user_id: ID,
        supervisor_full_name: "Dr Supervisor",
        score: "27.0000",
        max_marks: "30.0000",
        criterion_scores: [],
        qualitative_feedback: "Good.",
      },
      examiners: [
        {
          label: "Examiner 1",
          document_score: "34.0000",
          document_max_marks: "40.0000",
          document_criterion_scores: [],
          defence_score: "24.0000",
          defence_max_marks: "30.0000",
          defence_criterion_scores: [],
          total_score: "58.0000",
          formal_examination_feedback: "Solid.",
        },
      ],
      consolidated: {
        examiner_document_score: "34.0000",
        examiner_document_max_marks: "40.0000",
        examiner_defence_score: "24.0000",
        examiner_defence_max_marks: "30.0000",
        examiner_total_score: "58.0000",
        consolidation_method: "ARITHMETIC_MEAN",
        individual_supervisor_score: "27.0000",
        gross_score: "85.0000",
        effective_late_penalty: "0.0000",
        net_unrounded_score: "85.0000",
        final_rounded_score: "85.00",
        total_max_marks: "100.0000",
        pass_mark_threshold: "45.0000",
        letter_grade: "A",
        academic_outcome: "PASS",
      },
      completion: {
        conditions: {
          topic_approved: true,
          interim_milestones_approved: true,
          final_submission_approved: true,
          assessments_completed: true,
          result_published_and_passed: true,
        },
        all_conditions_met: true,
        status: "COMPLETED",
        is_completed: true,
      },
    };
    expect(studentResultBreakdownDtoSchema.safeParse(breakdown).success).toBe(
      true,
    );
    expect(
      studentResultBreakdownDtoSchema.safeParse({
        ...breakdown,
        examiners: [
          { ...breakdown.examiners[0], examiner_full_name: "Dr Secret" },
        ],
      }).success,
    ).toBe(false);
    expect(
      studentCompletionStatusDtoSchema.safeParse({
        project_id: ID,
        student_registration_id: ID,
        student_user_id: ID2,
        lifecycle_status: "COMPLETED",
        result_approval_status: "PUBLISHED",
        conditions: {
          topic_approved: true,
          interim_milestones_approved: true,
          final_submission_approved: true,
          assessments_completed: true,
          result_published_and_passed: false,
        },
        all_conditions_met: false,
        status: "COMPLETED",
        is_completed: true,
        academic_outcome: "FAIL",
        letter_grade: "F",
        published_at: "2027-06-15T13:30:00.000Z",
      }).success,
    ).toBe(true);
  });
});
