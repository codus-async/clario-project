import { PlanBillingInterval, PlanStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  createSubscriptionPlanBodySchema,
  planIdParamsSchema,
  updateSubscriptionPlanBodySchema,
} from "../../../modules/billing/schemas/subscription-plan.schemas.js";

const VALID_CREATE = {
  plan_code: "annual-5000",
  plan_name: "Annual 5,000",
  description: "Full-year institutional licence for up to 5,000 users.",
  price_kobo: 250_000_000,
  billing_interval: PlanBillingInterval.ANNUAL,
  billing_duration_days: 365,
  max_user_capacity: 5000,
} as const;

function firstIssue(result: {
  success: boolean;
  error?: { issues: Array<{ path: PropertyKey[]; message: string }> };
}): { path: PropertyKey[]; message: string } | undefined {
  return result.error?.issues[0];
}

describe("createSubscriptionPlanBodySchema (FR-007, AC-F02-01)", () => {
  it("defaults status to DRAFT and canonicalises the plan code", () => {
    const parsed = createSubscriptionPlanBodySchema.parse(VALID_CREATE);
    expect(parsed.status).toBe(PlanStatus.DRAFT);
    expect(parsed.plan_code).toBe("ANNUAL-5000");
    expect(parsed.price_kobo).toBe(250_000_000);
  });

  it("accepts an explicit ACTIVE plan with integer kobo", () => {
    const parsed = createSubscriptionPlanBodySchema.parse({
      ...VALID_CREATE,
      status: PlanStatus.ACTIVE,
    });
    expect(parsed.status).toBe(PlanStatus.ACTIVE);
  });

  it("rejects an ARCHIVED plan at creation", () => {
    const result = createSubscriptionPlanBodySchema.safeParse({
      ...VALID_CREATE,
      status: PlanStatus.ARCHIVED,
    });
    expect(result.success).toBe(false);
    expect(firstIssue(result)?.path).toContain("status");
  });

  it("rejects a fractional or negative kobo price", () => {
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        price_kobo: 10.5,
      }).success,
    ).toBe(false);
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        price_kobo: -1,
      }).success,
    ).toBe(false);
  });

  it("rejects capacity outside 1..5000", () => {
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        max_user_capacity: 0,
      }).success,
    ).toBe(false);
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        max_user_capacity: 5001,
      }).success,
    ).toBe(false);
  });

  it("rejects an unknown interval, zero duration and unknown fields", () => {
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        billing_interval: "WEEKLY",
      }).success,
    ).toBe(false);
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        billing_duration_days: 0,
      }).success,
    ).toBe(false);
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        currency: "USD",
      }).success,
    ).toBe(false);
  });

  it("rejects an out-of-range plan code", () => {
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        plan_code: "X",
      }).success,
    ).toBe(false);
    expect(
      createSubscriptionPlanBodySchema.safeParse({
        ...VALID_CREATE,
        plan_code: "X".repeat(31),
      }).success,
    ).toBe(false);
  });
});

describe("updateSubscriptionPlanBodySchema (FR-008, FR-009)", () => {
  it("accepts a partial update and canonicalises a changed code", () => {
    const parsed = updateSubscriptionPlanBodySchema.parse({
      plan_code: "semester-2500",
      price_kobo: 125_000_000,
    });
    expect(parsed.plan_code).toBe("SEMESTER-2500");
    expect(parsed.price_kobo).toBe(125_000_000);
  });

  it("accepts a status-only archive transition", () => {
    const parsed = updateSubscriptionPlanBodySchema.parse({
      status: PlanStatus.ARCHIVED,
    });
    expect(parsed.status).toBe(PlanStatus.ARCHIVED);
  });

  it("rejects an empty patch", () => {
    const result = updateSubscriptionPlanBodySchema.safeParse({});
    expect(result.success).toBe(false);
    expect(firstIssue(result)?.message).toMatch(/at least one field/i);
  });

  it("rejects an unknown status and an unknown field", () => {
    expect(
      updateSubscriptionPlanBodySchema.safeParse({ status: "RETIRED" }).success,
    ).toBe(false);
    expect(
      updateSubscriptionPlanBodySchema.safeParse({ subscribed: 2 }).success,
    ).toBe(false);
  });
});

describe("planIdParamsSchema", () => {
  it("accepts a UUID and rejects a malformed id", () => {
    expect(
      planIdParamsSchema.safeParse({
        plan_id: "018f2f7a-8a3c-7c4b-9d2e-3f4a5b6c7d8e",
      }).success,
    ).toBe(true);
    expect(planIdParamsSchema.safeParse({ plan_id: "not-a-uuid" }).success).toBe(
      false,
    );
  });
});
