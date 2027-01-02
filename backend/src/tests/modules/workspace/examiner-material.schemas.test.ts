import {
  examinationPackageDtoSchema,
  examinerProjectListDtoSchema,
  type ExaminerAssessmentStructureDto,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  examinerProjectParamsSchema,
  listExaminerProjectsQuerySchema,
} from "../../../modules/workspace/examiner-material.schemas.js";
import {
  serializeExaminationPackage,
  serializeExaminerProjectSummary,
  type AssembledExaminerProject,
} from "../../../modules/workspace/examiner-material.serializer.js";

const UUID = "0193f2a0-0000-7000-8000-000000000001";
const UUID2 = "0193f2a0-0000-7000-8000-000000000002";

const assembled: AssembledExaminerProject = {
  appointmentId: UUID,
  appointedAt: new Date("2027-05-01T09:00:00.000Z"),
  projectId: UUID2,
  projectType: "INDIVIDUAL" as AssembledExaminerProject["projectType"],
  approvedTopicTitle: "Approved topic",
  abstract: "Problem statement abstract",
  programmeId: UUID,
  programmeName: "Computer Science",
  programmeCode: "CSC",
  academicSessionId: UUID2,
  academicSessionLabel: "2026/2027",
  academicSessionStatus:
    "ACTIVE" as AssembledExaminerProject["academicSessionStatus"],
  lifecycleStatus:
    "UNDER_EXAMINATION" as AssembledExaminerProject["lifecycleStatus"],
  groupId: null,
  groupCode: null,
  students: [
    {
      student_registration_id: UUID,
      student_user_id: UUID2,
      full_name: "Student One",
      matriculation_number: "MAT/001",
      is_designated_submitter: false,
    },
  ],
  defenceSchedule: null,
  assessmentStatus:
    "PENDING" as AssembledExaminerProject["assessmentStatus"],
  finalDocument: null,
};

const structure: ExaminerAssessmentStructureDto = {
  is_configured: false,
  is_locked: false,
  total_max_marks: "100.0000",
  examiner_document_max_marks: "40.0000",
  examiner_defence_max_marks: "30.0000",
  pass_mark_threshold: "45.0000",
  examiner_document_criteria: [
    {
      criterion_id: "examiner-document",
      title: "Examiner document assessment",
      description: null,
      max_marks: "40.0000",
      sequence_order: 1,
    },
  ],
  examiner_defence_criteria: [
    {
      criterion_id: "examiner-defence",
      title: "Examiner defence assessment",
      description: null,
      max_marks: "30.0000",
      sequence_order: 1,
    },
  ],
  grade_scale_bands: [
    {
      letter_grade: "F",
      min_score: "0.0000",
      max_score: "45.0000",
      outcome: "FAIL" as ExaminerAssessmentStructureDto["grade_scale_bands"][number]["outcome"],
    },
    {
      letter_grade: "A",
      min_score: "45.0000",
      max_score: "100.0000",
      outcome: "PASS" as ExaminerAssessmentStructureDto["grade_scale_bands"][number]["outcome"],
    },
  ],
};

describe("examiner material schemas (F-50)", () => {
  it("list query: FR-169 filters + pagination defaults", () => {
    expect(listExaminerProjectsQuerySchema.parse({})).toEqual({ limit: 25 });
    expect(
      listExaminerProjectsQuerySchema.parse({
        programme_id: UUID,
        academic_session_id: UUID2,
        defence_date: "2027-05-20",
        assessment_status: "DRAFT",
        limit: "10",
      }),
    ).toEqual({
      programme_id: UUID,
      academic_session_id: UUID2,
      defence_date: "2027-05-20",
      assessment_status: "DRAFT",
      limit: 10,
    });
  });

  it("list query: scope smuggling and bad filters rejected", () => {
    for (const bad of [
      { institution_id: UUID },
      { examiner_user_id: UUID },
      { supervisor_user_id: UUID },
      { defence_date: "2027-02-30" },
      { defence_date: "20/05/2027" },
      { assessment_status: "GRADED" },
      { programme_id: "not-a-uuid" },
      { limit: "0" },
      { limit: "101" },
    ]) {
      expect(() => listExaminerProjectsQuerySchema.parse(bad)).toThrow();
    }
    expect(examinerProjectParamsSchema.parse({ project_id: UUID })).toEqual({
      project_id: UUID,
    });
    expect(() =>
      examinerProjectParamsSchema.parse({ project_id: UUID, extra: 1 }),
    ).toThrow();
  });

  it("serializer output parses against strict DTOs (blindness pin)", () => {
    const summary = serializeExaminerProjectSummary(assembled);
    const pkg = serializeExaminationPackage(assembled, structure);
    expect(
      examinerProjectListDtoSchema.parse({
        items: [summary],
        next_cursor: null,
        has_more: false,
        limit: 25,
        total_assigned_projects: 1,
      }).items,
    ).toHaveLength(1);
    expect(examinationPackageDtoSchema.parse(pkg)).toEqual(pkg);

    // BR-17: no score/penalty/feedback/supervisor field can appear,
    // and the strict DTOs reject one if a future change adds it.
    const wire = JSON.stringify({ summary, pkg }).toLowerCase();
    for (const forbidden of [
      "supervisor_score",
      "supervisor_criteria",
      "co_examiner",
      "penalty",
      "feedback",
      "discussion",
      "total_score",
      "subtotal",
    ]) {
      expect(wire).not.toContain(forbidden);
    }
    expect(() =>
      examinationPackageDtoSchema.parse({
        ...pkg,
        supervisor_total_score: "25.0000",
      }),
    ).toThrow();
    expect(() =>
      examinationPackageDtoSchema.parse({
        ...pkg,
        assessment_structure: {
          ...pkg.assessment_structure,
          supervisor_criteria: [],
        },
      }),
    ).toThrow();
  });
});
