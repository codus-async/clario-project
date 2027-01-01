import {
  AcademicEntityStatus,
  AcademicSessionStatus,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  changeAcademicSessionStatusBodySchema,
  createAcademicSessionBodySchema,
  createDepartmentBodySchema,
  createFacultyBodySchema,
  createProgrammeBodySchema,
  updateDepartmentBodySchema,
  updateFacultyBodySchema,
  updateProgrammeBodySchema,
  updateTimezoneBodySchema,
} from "../../../modules/institution/schemas/institution-structure.schemas.js";

const UUID = "11111111-1111-4111-8111-111111111111";

describe("F-09 faculty schemas (FR-025)", () => {
  it("accepts a valid create, upper-cases the code and defaults ACTIVE", () => {
    const parsed = createFacultyBodySchema.parse({
      name: "Faculty of Engineering",
      code: "eng",
    });
    expect(parsed).toMatchObject({
      name: "Faculty of Engineering",
      code: "ENG",
      status: AcademicEntityStatus.ACTIVE,
    });
  });

  it("rejects short names/codes and unknown fields (no tenant smuggling)", () => {
    expect(
      createFacultyBodySchema.safeParse({ name: "F", code: "ENG" }).success,
    ).toBe(false);
    expect(
      createFacultyBodySchema.safeParse({ name: "Faculty", code: "E" }).success,
    ).toBe(false);
    expect(
      createFacultyBodySchema.safeParse({
        name: "Faculty of Engineering",
        code: "ENG",
        institution_id: UUID,
      }).success,
    ).toBe(false);
  });

  it("patch requires at least one field and allows archive/reactivate", () => {
    expect(updateFacultyBodySchema.safeParse({}).success).toBe(false);
    expect(
      updateFacultyBodySchema.parse({ status: AcademicEntityStatus.ARCHIVED }),
    ).toEqual({ status: AcademicEntityStatus.ARCHIVED });
    expect(
      updateFacultyBodySchema.parse({ description: "  " }),
    ).toEqual({ description: null });
  });
});

describe("F-10 department schemas (FR-028)", () => {
  it("requires a parent faculty id", () => {
    expect(
      createDepartmentBodySchema.safeParse({
        name: "Computer Engineering",
        code: "CPE",
      }).success,
    ).toBe(false);
    expect(
      createDepartmentBodySchema.parse({
        faculty_id: UUID,
        name: "Computer Engineering",
        code: "cpe",
      }),
    ).toMatchObject({ faculty_id: UUID, code: "CPE" });
  });

  it("patch allows parent reassignment", () => {
    expect(updateDepartmentBodySchema.parse({ faculty_id: UUID })).toEqual({
      faculty_id: UUID,
    });
  });
});

describe("F-11 programme schemas (FR-031)", () => {
  it("rejects a client-supplied faculty_id (derived server-side)", () => {
    expect(
      createProgrammeBodySchema.safeParse({
        department_id: UUID,
        faculty_id: UUID,
        name: "B.Eng. Computer Engineering",
        code: "BENG-CPE",
      }).success,
    ).toBe(false);
    expect(
      createProgrammeBodySchema.parse({
        department_id: UUID,
        name: "B.Eng. Computer Engineering",
        code: "beng-cpe",
        degree_award_title: "B.Eng.",
      }),
    ).toMatchObject({ code: "BENG-CPE", degree_award_title: "B.Eng." });
  });

  it("patch requires at least one field", () => {
    expect(updateProgrammeBodySchema.safeParse({}).success).toBe(false);
  });
});

describe("F-12 session + timezone schemas (FR-034–FR-036)", () => {
  it("accepts AC-F12-01 create as ACTIVE and defaults UPCOMING", () => {
    expect(
      createAcademicSessionBodySchema.parse({
        session_label: "2026/2027",
        start_date: "2026-10-01",
        end_date: "2027-07-31",
        status: AcademicSessionStatus.ACTIVE,
      }),
    ).toMatchObject({ status: AcademicSessionStatus.ACTIVE });
    expect(
      createAcademicSessionBodySchema.parse({
        session_label: "2027/2028",
        start_date: "2027-10-01",
        end_date: "2028-07-31",
      }).status,
    ).toBe(AcademicSessionStatus.UPCOMING);
  });

  it("rejects end <= start (AC-F12-02), bad dates and direct CLOSED create", () => {
    const equal = createAcademicSessionBodySchema.safeParse({
      session_label: "2026/2027",
      start_date: "2026-10-01",
      end_date: "2026-10-01",
    });
    expect(equal.success).toBe(false);
    if (!equal.success) {
      expect(equal.error.issues[0]?.path).toEqual(["end_date"]);
    }
    expect(
      createAcademicSessionBodySchema.safeParse({
        session_label: "2026/2027",
        start_date: "2027-07-31",
        end_date: "2026-10-01",
      }).success,
    ).toBe(false);
    expect(
      createAcademicSessionBodySchema.safeParse({
        session_label: "2026/2027",
        start_date: "01/10/2026",
        end_date: "2027-07-31",
      }).success,
    ).toBe(false);
    expect(
      createAcademicSessionBodySchema.safeParse({
        session_label: "2026/2027",
        start_date: "2026-10-01",
        end_date: "2027-07-31",
        status: AcademicSessionStatus.CLOSED,
      }).success,
    ).toBe(false);
  });

  it("status body accepts any enum target (transition rules are service-side)", () => {
    expect(
      changeAcademicSessionStatusBodySchema.parse({
        status: AcademicSessionStatus.CLOSED,
      }),
    ).toEqual({ status: AcademicSessionStatus.CLOSED });
    expect(
      changeAcademicSessionStatusBodySchema.safeParse({ status: "OPEN" })
        .success,
    ).toBe(false);
  });

  it("timezone must be a valid IANA identifier (FR-036)", () => {
    expect(
      updateTimezoneBodySchema.parse({ timezone_iana: "Africa/Lagos" }),
    ).toEqual({ timezone_iana: "Africa/Lagos" });
    expect(
      updateTimezoneBodySchema.safeParse({ timezone_iana: "Lagos/Africa" })
        .success,
    ).toBe(false);
    expect(
      updateTimezoneBodySchema.safeParse({ timezone_iana: "" }).success,
    ).toBe(false);
  });
});
