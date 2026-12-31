import { SubscriptionStatus, TenantStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  decodeInstitutionCursor,
  encodeInstitutionCursor,
  serializeInstitutionTenant,
  toCursorPageMeta,
  type InstitutionRow,
} from "../../../modules/platform/institution.serializer.js";

const ROW: InstitutionRow = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "University of Lagos",
  code_slug: "UNILAG",
  country: "Nigeria",
  timezone_iana: "Africa/Lagos",
  primary_contact_name: "Prof. Folashade Ogunsola",
  primary_contact_email: "ict-admin@unilag.edu.ng",
  primary_contact_phone: null,
  account_status: "ACTIVE",
  created_at: new Date("2026-01-02T03:04:05.000Z"),
};

describe("serializeInstitutionTenant (FR-005, D4/D8)", () => {
  it("emits snake_case fields with explicit null subscription data", () => {
    const wire = serializeInstitutionTenant(ROW, { activeUserCount: 42 });
    expect(wire).toMatchObject({
      id: ROW.id,
      code_slug: "UNILAG",
      timezone_iana: "Africa/Lagos",
      account_status: TenantStatus.ACTIVE,
      subscription_status: null,
      active_user_count: 42,
      max_user_capacity: null,
      created_at_utc: "2026-01-02T03:04:05.000Z",
    });
    expect(wire).not.toHaveProperty("accountStatus");
  });

  it("passes through known subscription data when present", () => {
    const wire = serializeInstitutionTenant(ROW, {
      activeUserCount: 0,
      subscriptionStatus: SubscriptionStatus.GRACE_PERIOD,
      maxUserCapacity: 500,
    });
    expect(wire.subscription_status).toBe("GRACE_PERIOD");
    expect(wire.max_user_capacity).toBe(500);
    expect(wire.active_user_count).toBe(0);
  });
});

describe("cursor helpers (D8)", () => {
  it("encodes the institution id and normalises case", () => {
    expect(encodeInstitutionCursor("AB12")).toBe("ab12");
    expect(decodeInstitutionCursor("  AB12  ")).toBe("ab12");
  });

  it("serialises the cursor meta with snake_case keys", () => {
    expect(toCursorPageMeta(ROW.id, true, 25)).toEqual({
      next_cursor: ROW.id.toLowerCase(),
      has_more: true,
      limit: 25,
    });
    expect(toCursorPageMeta(null, false, 25).next_cursor).toBeNull();
    expect(toCursorPageMeta(ROW.id, false, 25).next_cursor).toBeNull();
  });
});
