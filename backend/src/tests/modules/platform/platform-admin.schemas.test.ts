import { describe, expect, it } from "vitest";

import { serializePlatformAdmin } from "../../../modules/platform/platform-admin.serializer.js";
import {
  deactivatePlatformAdminBodySchema,
  invitePlatformAdminBodySchema,
  platformAdminIdParamsSchema,
} from "../../../modules/platform/schemas/platform-admin.schemas.js";

describe("invitePlatformAdminBodySchema (FR-018)", () => {
  it("accepts a full name and email, trimming whitespace", () => {
    const parsed = invitePlatformAdminBodySchema.parse({
      full_name: "  Ada Admin  ",
      email: "  ada@example.com  ",
    });
    expect(parsed).toEqual({
      full_name: "Ada Admin",
      email: "ada@example.com",
    });
  });

  it("rejects a one-character name and a malformed email", () => {
    expect(
      invitePlatformAdminBodySchema.safeParse({
        full_name: "A",
        email: "ada@example.com",
      }).success,
    ).toBe(false);
    expect(
      invitePlatformAdminBodySchema.safeParse({
        full_name: "Ada Admin",
        email: "not-an-email",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown fields", () => {
    expect(
      invitePlatformAdminBodySchema.safeParse({
        full_name: "Ada Admin",
        email: "ada@example.com",
        is_platform_admin: true,
      }).success,
    ).toBe(false);
  });
});

describe("platform admin params/body schemas", () => {
  it("requires a UUID user_id", () => {
    expect(
      platformAdminIdParamsSchema.safeParse({
        user_id: "22222222-2222-4222-8222-222222222222",
      }).success,
    ).toBe(true);
    expect(
      platformAdminIdParamsSchema.safeParse({ user_id: "nope" }).success,
    ).toBe(false);
  });

  it("deactivate takes an empty body only", () => {
    expect(deactivatePlatformAdminBodySchema.safeParse({}).success).toBe(
      true,
    );
    expect(
      deactivatePlatformAdminBodySchema.safeParse({ reason: "x" }).success,
    ).toBe(false);
  });
});

describe("serializePlatformAdmin (F-05 §D)", () => {
  it("emits directory metadata only, with MFA status derived", () => {
    const wire = serializePlatformAdmin({
      id: "22222222-2222-4222-8222-222222222222",
      full_name: "Ada Admin",
      email: "ada@example.com",
      account_status: "ACTIVE",
      mfa_required: true,
      mfa_enrolled: false,
      last_login_at: new Date("2026-12-31T10:00:00.000Z"),
      invitation_expires_at: null,
      created_at: new Date("2026-12-30T10:00:00.000Z"),
    });

    expect(wire).toEqual({
      id: "22222222-2222-4222-8222-222222222222",
      full_name: "Ada Admin",
      email: "ada@example.com",
      account_status: "ACTIVE",
      mfa_required: true,
      mfa_enrolled: false,
      mfa_status: "PENDING",
      last_login_at_utc: "2026-12-31T10:00:00.000Z",
      invitation_expires_at_utc: null,
      created_at_utc: "2026-12-30T10:00:00.000Z",
    });
  });
});
