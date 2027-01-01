import { SubscriptionStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  assignSubscriptionBodySchema,
  changeSubscriptionStatusBodySchema,
  graceOverrideBodySchema,
  listSubscriptionsQuerySchema,
  selectPlanBodySchema,
  updateGracePeriodSettingsBodySchema,
} from "../../../modules/billing/schemas/subscription.schemas.js";

const PLAN_ID = "0192f3c4-7b3a-7c1e-9a2b-3c4d5e6f7a8b";
const BILLING = {
  billing_legal_name: "Example University",
  billing_email: "billing@example.edu",
};

describe("grace period schemas (FR-015, AC-F04-02)", () => {
  it("rejects negative and non-integer grace days", () => {
    expect(
      updateGracePeriodSettingsBodySchema.safeParse({
        default_grace_period_days: -5,
      }).success,
    ).toBe(false);
    expect(
      updateGracePeriodSettingsBodySchema.safeParse({
        default_grace_period_days: 14.5,
      }).success,
    ).toBe(false);
    expect(
      updateGracePeriodSettingsBodySchema.safeParse({
        default_grace_period_days: 91,
      }).success,
    ).toBe(false);
  });

  it("accepts 0..90 and OD-06 matrix toggles", () => {
    const parsed = updateGracePeriodSettingsBodySchema.parse({
      default_grace_period_days: 14,
      grace_period_permissions: { allow_academic_writes: true },
      expired_permissions: { allow_academic_writes: false },
    });
    expect(parsed.default_grace_period_days).toBe(14);
  });

  it("override requires a 10-300 char justification, null clears", () => {
    expect(
      graceOverrideBodySchema.safeParse({
        override_grace_period_days: 30,
        justification: "short",
      }).success,
    ).toBe(false);
    expect(
      graceOverrideBodySchema.parse({
        override_grace_period_days: null,
        justification: "Returning to the platform default.",
      }).override_grace_period_days,
    ).toBeNull();
  });
});

describe("assign / status / select schemas (FR-010-FR-013)", () => {
  it("assign defaults to PENDING_PAYMENT (activate=false)", () => {
    const parsed = assignSubscriptionBodySchema.parse({
      plan_id: PLAN_ID,
      ...BILLING,
    });
    expect(parsed.activate).toBe(false);
  });

  it("assign rejects period end before start and unknown fields", () => {
    expect(
      assignSubscriptionBodySchema.safeParse({
        plan_id: PLAN_ID,
        ...BILLING,
        current_period_start: "2027-01-01T00:00:00.000Z",
        current_period_end: "2026-01-01T00:00:00.000Z",
      }).success,
    ).toBe(false);
    expect(
      assignSubscriptionBodySchema.safeParse({
        plan_id: PLAN_ID,
        ...BILLING,
        surprise: true,
      }).success,
    ).toBe(false);
  });

  it("manual status cannot target GRACE_PERIOD or PENDING_PAYMENT", () => {
    for (const target of [
      SubscriptionStatus.GRACE_PERIOD,
      SubscriptionStatus.PENDING_PAYMENT,
    ]) {
      expect(
        changeSubscriptionStatusBodySchema.safeParse({
          target_status: target,
        }).success,
      ).toBe(false);
    }
    expect(
      changeSubscriptionStatusBodySchema.parse({
        target_status: SubscriptionStatus.ACTIVE,
      }).target_status,
    ).toBe(SubscriptionStatus.ACTIVE);
  });

  it("select-plan needs only a plan id when a profile exists", () => {
    expect(selectPlanBodySchema.parse({ plan_id: PLAN_ID }).plan_id).toBe(
      PLAN_ID,
    );
  });

  it("list filters validate status enum and renewal window", () => {
    expect(
      listSubscriptionsQuerySchema.safeParse({ status: "TRIAL" }).success,
    ).toBe(false);
    expect(
      listSubscriptionsQuerySchema.parse({
        status: SubscriptionStatus.GRACE_PERIOD,
        renewal_before: "2027-01-01T00:00:00.000Z",
      }).status,
    ).toBe(SubscriptionStatus.GRACE_PERIOD);
  });
});
