import {
  GuardianConsentStatus,
  RoleCode,
  UserAccountStatus,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  createInstitutionUserBodySchema,
  deactivateInstitutionUserBodySchema,
  institutionUserIdParamsSchema,
  listInstitutionUsersQuerySchema,
  recoveryAssistBodySchema,
  replaceInstitutionUserRolesBodySchema,
  updateInstitutionUserBodySchema,
} from "../../../modules/institution/schemas/institution-users.schemas.js";

const UUID = "11111111-1111-4111-8111-111111111111";

const validCreate = {
  full_name: "Adaeze Okafor",
  email: "adaeze.okafor@example.edu",
  institutional_id_number: "UNILAG/STU/2027/001",
  initial_roles: [RoleCode.STUDENT],
};

describe("F-13 create user schema (FR-038, FR-041)", () => {
  it("accepts a valid create and defaults is_under_18 to false", () => {
    const parsed = createInstitutionUserBodySchema.parse(validCreate);
    expect(parsed).toMatchObject({
      full_name: "Adaeze Okafor",
      is_under_18: false,
      initial_roles: [RoleCode.STUDENT],
    });
  });

  it("accepts staff multi-role and under-18 guardian fields", () => {
    const parsed = createInstitutionUserBodySchema.parse({
      ...validCreate,
      initial_roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
      is_under_18: true,
      guardian_name: "Ngozi Okafor",
      guardian_email: "ngozi@example.com",
      guardian_consent_status: GuardianConsentStatus.PENDING_VERIFICATION,
    });
    expect(parsed.initial_roles).toHaveLength(2);
    expect(parsed.guardian_consent_status).toBe(
      GuardianConsentStatus.PENDING_VERIFICATION,
    );
  });

  it("rejects tenant/status smuggling and malformed identity fields", () => {
    for (const body of [
      { ...validCreate, institution_id: UUID },
      { ...validCreate, account_status: UserAccountStatus.ACTIVE },
      { ...validCreate, email: "not-an-email" },
      { ...validCreate, full_name: "A" },
      { ...validCreate, institutional_id_number: "  " },
      { ...validCreate, primary_department_id: "not-a-uuid" },
    ]) {
      expect(createInstitutionUserBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });

  it("rejects PLATFORM_ADMIN, empty/duplicate roles and STUDENT mixes (FR-046)", () => {
    for (const initial_roles of [
      [RoleCode.PLATFORM_ADMIN],
      [],
      [RoleCode.STUDENT, RoleCode.STUDENT],
      [RoleCode.STUDENT, RoleCode.PROJECT_SUPERVISOR],
      [RoleCode.INSTITUTIONAL_ADMIN, RoleCode.STUDENT],
    ]) {
      expect(
        createInstitutionUserBodySchema.safeParse({
          ...validCreate,
          initial_roles,
        }).success,
      ).toBe(false);
    }
  });
});

describe("F-13 directory query schema (F-13 §D)", () => {
  it("defaults the page limit and accepts search/status/role/department filters", () => {
    expect(listInstitutionUsersQuerySchema.parse({})).toEqual({ limit: 25 });
    expect(
      listInstitutionUsersQuerySchema.parse({
        search: "adaeze",
        status: UserAccountStatus.INVITED,
        role: RoleCode.STUDENT,
        department_id: UUID,
        limit: "10",
      }),
    ).toMatchObject({ limit: 10, status: UserAccountStatus.INVITED });
  });

  it("rejects unknown filters, PLATFORM_ADMIN role and oversized limits", () => {
    for (const query of [
      { institution_id: UUID },
      { role: RoleCode.PLATFORM_ADMIN },
      { limit: 101 },
      { limit: 0 },
      { cursor: "not-a-uuid" },
    ]) {
      expect(listInstitutionUsersQuerySchema.safeParse(query).success).toBe(
        false,
      );
    }
  });
});

describe("F-13 update / deactivate / recovery schemas (FR-041–FR-044)", () => {
  it("patch requires at least one field and excludes roles/status", () => {
    expect(updateInstitutionUserBodySchema.safeParse({}).success).toBe(false);
    expect(
      updateInstitutionUserBodySchema.safeParse({
        initial_roles: [RoleCode.STUDENT],
      }).success,
    ).toBe(false);
    expect(
      updateInstitutionUserBodySchema.safeParse({
        account_status: UserAccountStatus.DEACTIVATED,
      }).success,
    ).toBe(false);
    expect(
      updateInstitutionUserBodySchema.parse({
        primary_department_id: null,
        guardian_consent_status: GuardianConsentStatus.VERIFIED,
      }),
    ).toEqual({
      primary_department_id: null,
      guardian_consent_status: GuardianConsentStatus.VERIFIED,
    });
  });

  it("deactivate takes no fields; recovery action is optional but bounded", () => {
    expect(deactivateInstitutionUserBodySchema.parse({})).toEqual({});
    expect(
      deactivateInstitutionUserBodySchema.safeParse({ reason: "left" })
        .success,
    ).toBe(false);
    expect(recoveryAssistBodySchema.parse({})).toEqual({});
    expect(
      recoveryAssistBodySchema.parse({ action: "CLEAR_LOCKOUT" }),
    ).toEqual({ action: "CLEAR_LOCKOUT" });
    expect(
      recoveryAssistBodySchema.safeParse({ action: "DELETE" }).success,
    ).toBe(false);
  });

  it("path user_id must be a UUID", () => {
    expect(institutionUserIdParamsSchema.parse({ user_id: UUID })).toEqual({
      user_id: UUID,
    });
    expect(
      institutionUserIdParamsSchema.safeParse({ user_id: "usr_1" }).success,
    ).toBe(false);
  });
});

describe("F-14 replace roles schema (FR-045, FR-046)", () => {
  it("accepts staff multi-role and single-role sets", () => {
    expect(
      replaceInstitutionUserRolesBodySchema.parse({
        roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
      }),
    ).toEqual({
      roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
    });
    expect(
      replaceInstitutionUserRolesBodySchema.parse({
        roles: [RoleCode.STUDENT],
      }),
    ).toEqual({ roles: [RoleCode.STUDENT] });
  });

  it("rejects empty, duplicate, PLATFORM_ADMIN, STUDENT-mixed and smuggled fields", () => {
    for (const body of [
      { roles: [] },
      { roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_SUPERVISOR] },
      { roles: [RoleCode.PLATFORM_ADMIN] },
      { roles: [RoleCode.STUDENT, RoleCode.PROJECT_EXAMINER] },
      { roles: [RoleCode.STUDENT, RoleCode.PROJECT_COORDINATOR] },
      { roles: ["SUPERUSER"] },
      { roles: [RoleCode.STUDENT], institution_id: UUID },
      {},
    ]) {
      expect(replaceInstitutionUserRolesBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });
});
