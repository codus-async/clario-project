import { describe, expect, it } from "vitest";

import {
  cohortStudentIdParamsSchema,
  listCohortStudentsQuerySchema,
  registerCohortStudentBodySchema,
  removeCohortStudentBodySchema,
  updateCohortStudentBodySchema,
} from "../../../modules/coordinator/schemas/cohort-students.schemas.js";

const UUID = "11111111-1111-4111-8111-111111111111";

const validNewStudent = {
  full_name: "Adaeze Okafor",
  email: "adaeze.okafor@example.edu",
  matriculation_number: "CSC/2022/045",
};

describe("F-19 register cohort student schema (FR-059)", () => {
  it("accepts the existing-student shape", () => {
    expect(
      registerCohortStudentBodySchema.parse({ student_user_id: UUID }),
    ).toEqual({ student_user_id: UUID });
  });

  it("accepts the new-student shape and defaults is_under_18 to false", () => {
    const parsed = registerCohortStudentBodySchema.parse(validNewStudent);
    expect(parsed).toMatchObject({
      ...validNewStudent,
      is_under_18: false,
    });
  });

  it("accepts under-18 guardian fields on the new-student shape", () => {
    const parsed = registerCohortStudentBodySchema.parse({
      ...validNewStudent,
      is_under_18: true,
      guardian_name: "Ngozi Okafor",
      guardian_email: "ngozi@example.com",
      guardian_consent_status: "PENDING_VERIFICATION",
    });
    expect(parsed).toMatchObject({ is_under_18: true });
  });

  it("rejects mixed shapes and empty bodies", () => {
    for (const body of [
      { student_user_id: UUID, ...validNewStudent },
      { student_user_id: UUID, matriculation_number: "CSC/2022/045" },
      {},
      { full_name: "Adaeze Okafor" },
    ]) {
      expect(registerCohortStudentBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });

  it("rejects scope smuggling (AC-F19-03): programme/session/tenant never from body", () => {
    for (const body of [
      { student_user_id: UUID, programme_id: UUID },
      { student_user_id: UUID, academic_session_id: UUID },
      { ...validNewStudent, institution_id: UUID },
      { ...validNewStudent, programme_id: UUID },
      { ...validNewStudent, cohort_status: "ALLOCATED" },
      { ...validNewStudent, account_status: "ACTIVE" },
      { ...validNewStudent, initial_roles: ["STUDENT"] },
    ]) {
      expect(registerCohortStudentBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });

  it("rejects malformed identity fields", () => {
    for (const body of [
      { student_user_id: "not-a-uuid" },
      { ...validNewStudent, email: "not-an-email" },
      { ...validNewStudent, full_name: "A" },
      { ...validNewStudent, matriculation_number: "  " },
      { ...validNewStudent, is_under_18: "false" },
    ]) {
      expect(registerCohortStudentBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });
});

describe("F-19 roster query schema (FR-062)", () => {
  it("defaults pagination and accepts every filter", () => {
    expect(listCohortStudentsQuerySchema.parse({})).toMatchObject({
      limit: 25,
    });
    expect(
      listCohortStudentsQuerySchema.parse({
        search: "adaeze",
        cohort_status: "REGISTERED_AWAITING_TOPIC",
        arrangement_type: "UNASSIGNED",
        topic_status: "SUBMITTED_AWAITING_SUPERVISOR",
        cursor: UUID,
        limit: "25",
      }),
    ).toMatchObject({ limit: 25, arrangement_type: "UNASSIGNED" });
  });

  it("rejects unknown filters, scope params and bad pagination", () => {
    for (const query of [
      { programme_id: UUID },
      { academic_session_id: UUID },
      { cohort_status: "REGISTERED" },
      { arrangement_type: "INDIVIDUAL_PROJECT" },
      { topic_status: "PENDING" },
      { limit: "0" },
      { limit: "101" },
      { cursor: "not-a-uuid" },
    ]) {
      expect(listCohortStudentsQuerySchema.safeParse(query).success).toBe(
        false,
      );
    }
  });
});

describe("F-19 update/remove schemas (FR-062)", () => {
  it("PATCH accepts matriculation correction only", () => {
    expect(
      updateCohortStudentBodySchema.parse({
        matriculation_number: "CSC/2022/046",
      }),
    ).toEqual({ matriculation_number: "CSC/2022/046" });
    for (const body of [
      {},
      { full_name: "New Name" },
      { email: "new@example.edu" },
      { cohort_status: "ALLOCATED" },
      { matriculation_number: "CSC/2022/046", programme_id: UUID },
    ]) {
      expect(updateCohortStudentBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });

  it("remove takes no fields; params are a registration UUID", () => {
    expect(removeCohortStudentBodySchema.parse({})).toEqual({});
    expect(
      removeCohortStudentBodySchema.safeParse({ reason: "error" }).success,
    ).toBe(false);
    expect(
      cohortStudentIdParamsSchema.parse({ registration_id: UUID }),
    ).toEqual({ registration_id: UUID });
    expect(
      cohortStudentIdParamsSchema.safeParse({ registration_id: "x" }).success,
    ).toBe(false);
  });
});
