import { TenantStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  changeInstitutionStatusBodySchema,
  createInstitutionBodySchema,
  initiateArchiveExportBodySchema,
  listInstitutionsQuerySchema,
  updateInstitutionBodySchema,
} from "../../../modules/platform/schemas/institution.schemas.js";

const VALID_CREATE = {
  name: "University of Lagos",
  code_slug: "unilag",
  primary_contact_name: "Prof. Folashade Ogunsola",
  primary_contact_email: "ict-admin@unilag.edu.ng",
} as const;

function firstIssue(result: {
  success: boolean;
  error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
}): { path: PropertyKey[]; message: string } | undefined {
  return result.error?.issues[0];
}

describe("createInstitutionBodySchema (FR-001)", () => {
  it("fills the documented defaults and canonicalises the code", () => {
    const parsed = createInstitutionBodySchema.parse(VALID_CREATE);
    expect(parsed.country).toBe("Nigeria");
    expect(parsed.timezone_iana).toBe("Africa/Lagos");
    expect(parsed.initial_status).toBe(TenantStatus.PENDING_ACTIVATION);
    expect(parsed.code_slug).toBe("UNILAG");
  });

  it("accepts an explicit ACTIVE initial status with a valid timezone", () => {
    const parsed = createInstitutionBodySchema.parse({
      ...VALID_CREATE,
      timezone_iana: "Africa/Lagos",
      initial_status: "ACTIVE",
    });
    expect(parsed.initial_status).toBe(TenantStatus.ACTIVE);
  });

  it("rejects an invalid IANA timezone", () => {
    const result = createInstitutionBodySchema.safeParse({
      ...VALID_CREATE,
      timezone_iana: "Mars/Phobos",
    });
    expect(result.success).toBe(false);
    expect(firstIssue(result)?.path).toContain("timezone_iana");
  });

  it("rejects a malformed contact email", () => {
    const result = createInstitutionBodySchema.safeParse({
      ...VALID_CREATE,
      primary_contact_email: "not-an-email",
    });
    expect(result.success).toBe(false);
    expect(firstIssue(result)?.path).toContain("primary_contact_email");
  });

  it("rejects an over-long name and an out-of-range code", () => {
    expect(
      createInstitutionBodySchema.safeParse({
        ...VALID_CREATE,
        name: "x".repeat(151),
      }).success,
    ).toBe(false);
    expect(
      createInstitutionBodySchema.safeParse({ ...VALID_CREATE, code_slug: "A" })
        .success,
    ).toBe(false);
    expect(
      createInstitutionBodySchema.safeParse({
        ...VALID_CREATE,
        code_slug: "A".repeat(21),
      }).success,
    ).toBe(false);
  });

  it("rejects undocumented fields", () => {
    const result = createInstitutionBodySchema.safeParse({
      ...VALID_CREATE,
      initialPlanId: "plan-1",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a non-creatable initial status", () => {
    const result = createInstitutionBodySchema.safeParse({
      ...VALID_CREATE,
      initial_status: "TERMINATED",
    });
    expect(result.success).toBe(false);
  });
});

describe("updateInstitutionBodySchema (FR-001)", () => {
  it("requires at least one mutable field", () => {
    expect(updateInstitutionBodySchema.safeParse({}).success).toBe(false);
  });

  it("accepts a partial update and a phone cleared to null", () => {
    const parsed = updateInstitutionBodySchema.parse({
      primary_contact_phone: null,
      timezone_iana: "Africa/Lagos",
    });
    expect(parsed.primary_contact_phone).toBeNull();
    expect(parsed.timezone_iana).toBe("Africa/Lagos");
  });

  it("rejects a malformed email", () => {
    const result = updateInstitutionBodySchema.safeParse({
      primary_contact_email: "bad",
    });
    expect(result.success).toBe(false);
  });
});

describe("changeInstitutionStatusBodySchema (FR-003, D5)", () => {
  it("rejects TERMINATED", () => {
    const result = changeInstitutionStatusBodySchema.safeParse({
      target_status: "TERMINATED",
    });
    expect(result.success).toBe(false);
    expect(firstIssue(result)?.path).toContain("target_status");
  });

  it("requires a reason for SUSPENDED and PENDING_TERMINATION", () => {
    for (const target of ["SUSPENDED", "PENDING_TERMINATION"] as const) {
      const result = changeInstitutionStatusBodySchema.safeParse({
        target_status: target,
      });
      expect(result.success).toBe(false);
      expect(firstIssue(result)?.path).toContain("reason");
    }
  });

  it("rejects a reason outside 10–500 characters", () => {
    expect(
      changeInstitutionStatusBodySchema.safeParse({
        target_status: "SUSPENDED",
        reason: "too short",
      }).success,
    ).toBe(false);
    expect(
      changeInstitutionStatusBodySchema.safeParse({
        target_status: "SUSPENDED",
        reason: "x".repeat(501),
      }).success,
    ).toBe(false);
  });

  it("accepts a reasoned suspension and a reasonless activation", () => {
    expect(
      changeInstitutionStatusBodySchema.parse({
        target_status: "SUSPENDED",
        reason: "Unpaid subscription after grace period.",
      }).target_status,
    ).toBe(TenantStatus.SUSPENDED);
    expect(
      changeInstitutionStatusBodySchema.parse({ target_status: "ACTIVE" })
        .target_status,
    ).toBe(TenantStatus.ACTIVE);
  });
});

describe("initiateArchiveExportBodySchema (FR-024, AC-F08-02)", () => {
  it("rejects a missing reference or justification", () => {
    expect(
      initiateArchiveExportBodySchema.safeParse({ justification: "A valid justification." })
        .success,
    ).toBe(false);
    expect(
      initiateArchiveExportBodySchema.safeParse({
        support_request_reference: "SUP-1234",
      }).success,
    ).toBe(false);
  });

  it("rejects a too-short justification", () => {
    const result = initiateArchiveExportBodySchema.safeParse({
      support_request_reference: "SUP-1234",
      justification: "short",
    });
    expect(result.success).toBe(false);
    expect(firstIssue(result)?.path).toContain("justification");
  });

  it("accepts a complete export request", () => {
    const parsed = initiateArchiveExportBodySchema.parse({
      support_request_reference: "SUP-1234",
      justification: "Pre-termination recovery per support case SUP-1234.",
    });
    expect(parsed.support_request_reference).toBe("SUP-1234");
  });
});

describe("listInstitutionsQuerySchema (FR-005, D8)", () => {
  it("defaults the page limit and parses a status filter", () => {
    const parsed = listInstitutionsQuerySchema.parse({
      status: "SUSPENDED",
      search: "lagos",
    });
    expect(parsed.limit).toBe(25);
    expect(parsed.status).toBe(TenantStatus.SUSPENDED);
    expect(parsed.search).toBe("lagos");
  });

  it("rejects a limit above the maximum page size", () => {
    expect(listInstitutionsQuerySchema.safeParse({ limit: "101" }).success).toBe(
      false,
    );
  });
});
