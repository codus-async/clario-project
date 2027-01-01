import { SupervisorEligibilityStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  createCoordinatorAppointmentBodySchema,
  createSupervisorBodySchema,
  listCoordinatorAppointmentsQuerySchema,
  listSupervisorsQuerySchema,
  revokeCoordinatorAppointmentBodySchema,
  updateSupervisorBodySchema,
} from "../../../modules/institution/schemas/institution-assignments.schemas.js";

const USER_ID = "11111111-1111-4111-8111-111111111111";
const PROGRAMME_ID = "22222222-2222-4222-8222-222222222222";
const SESSION_ID = "33333333-3333-4333-8333-333333333333";
const DEPARTMENT_ID = "44444444-4444-4444-8444-444444444444";

describe("F-15 coordinator appointment schemas (FR-049–FR-052)", () => {
  it("accepts exactly one user/programme/session triple", () => {
    const parsed = createCoordinatorAppointmentBodySchema.parse({
      user_id: USER_ID,
      programme_id: PROGRAMME_ID,
      academic_session_id: SESSION_ID,
    });
    expect(parsed.user_id).toBe(USER_ID);
  });

  it("rejects tenant smuggling and unknown fields", () => {
    for (const body of [
      {
        user_id: USER_ID,
        programme_id: PROGRAMME_ID,
        academic_session_id: SESSION_ID,
        institution_id: USER_ID,
      },
      { user_id: USER_ID, programme_id: PROGRAMME_ID },
      {
        user_id: "not-a-uuid",
        programme_id: PROGRAMME_ID,
        academic_session_id: SESSION_ID,
      },
    ]) {
      expect(
        createCoordinatorAppointmentBodySchema.safeParse(body).success,
      ).toBe(false);
    }
  });

  it("list query defaults limit and validates status", () => {
    expect(listCoordinatorAppointmentsQuerySchema.parse({}).limit).toBe(25);
    expect(
      listCoordinatorAppointmentsQuerySchema.safeParse({ status: "CLOSED" })
        .success,
    ).toBe(false);
    expect(
      listCoordinatorAppointmentsQuerySchema.parse({ status: "ARCHIVED" })
        .status,
    ).toBe("ARCHIVED");
  });

  it("revoke reason is optional but bounded when present", () => {
    expect(revokeCoordinatorAppointmentBodySchema.parse({})).toEqual({});
    expect(
      revokeCoordinatorAppointmentBodySchema.safeParse({
        revocation_reason: "x".repeat(501),
      }).success,
    ).toBe(false);
    expect(
      revokeCoordinatorAppointmentBodySchema.safeParse({
        revocation_reason: "  ",
      }).success,
    ).toBe(false);
  });
});

describe("F-16 supervisor record schemas (FR-053–FR-055)", () => {
  it("applies defaults for tags and eligibility", () => {
    const parsed = createSupervisorBodySchema.parse({
      user_id: USER_ID,
      academic_title: "Dr.",
      primary_department_id: DEPARTMENT_ID,
    });
    expect(parsed.specialization_tags).toEqual([]);
    expect(parsed.eligibility_status).toBe(
      SupervisorEligibilityStatus.AVAILABLE,
    );
  });

  it("rejects permitted-programmes field instead of dropping it (FR-053 deferral)", () => {
    expect(
      createSupervisorBodySchema.safeParse({
        user_id: USER_ID,
        academic_title: "Dr.",
        primary_department_id: DEPARTMENT_ID,
        permitted_programme_ids: [PROGRAMME_ID],
      }).success,
    ).toBe(false);
    expect(
      updateSupervisorBodySchema.safeParse({
        permitted_programme_ids: [PROGRAMME_ID],
      }).success,
    ).toBe(false);
  });

  it("bounds title and tags, rejects duplicate tags case-insensitively", () => {
    const base = {
      user_id: USER_ID,
      academic_title: "Dr.",
      primary_department_id: DEPARTMENT_ID,
    };
    expect(
      createSupervisorBodySchema.safeParse({
        ...base,
        academic_title: "x".repeat(31),
      }).success,
    ).toBe(false);
    expect(
      createSupervisorBodySchema.safeParse({
        ...base,
        specialization_tags: ["Machine Learning", "machine learning"],
      }).success,
    ).toBe(false);
    expect(
      createSupervisorBodySchema.safeParse({
        ...base,
        specialization_tags: Array.from({ length: 21 }, (_, i) => `tag-${i}`),
      }).success,
    ).toBe(false);
  });

  it("PATCH requires at least one field; list filters validate", () => {
    expect(updateSupervisorBodySchema.safeParse({}).success).toBe(false);
    expect(
      updateSupervisorBodySchema.parse({ eligibility_status: "INACTIVE" })
        .eligibility_status,
    ).toBe(SupervisorEligibilityStatus.INACTIVE);
    expect(
      listSupervisorsQuerySchema.safeParse({ eligibility_status: "BUSY" })
        .success,
    ).toBe(false);
    expect(listSupervisorsQuerySchema.parse({}).limit).toBe(25);
  });
});
