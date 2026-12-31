import { PlanBillingInterval, PlanStatus } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  serializeSubscriptionPlan,
  type SubscriptionPlanRow,
} from "../../../modules/billing/subscription-plan.serializer.js";

const ROW: SubscriptionPlanRow = {
  id: "018f2f7a-8a3c-7c4b-9d2e-3f4a5b6c7d8e",
  plan_code: "ANNUAL-5000",
  plan_name: "Annual 5,000",
  description: "Full-year licence.",
  currency: "NGN",
  price_kobo: 250_000_000n,
  billing_interval: PlanBillingInterval.ANNUAL,
  billing_duration_days: 365,
  max_user_capacity: 5000,
  status: PlanStatus.ACTIVE,
  created_at: new Date("2026-12-12T08:00:00.000Z"),
  updated_at: new Date("2026-12-12T09:30:00.000Z"),
};

describe("serializeSubscriptionPlan (F-02 §G)", () => {
  it("converts BIGINT kobo to a number and emits ISO timestamps", () => {
    const wire = serializeSubscriptionPlan(ROW, 3);

    expect(wire.price_kobo).toBe(250_000_000);
    expect(typeof wire.price_kobo).toBe("number");
    expect(wire.created_at_utc).toBe("2026-12-12T08:00:00.000Z");
    expect(wire.updated_at_utc).toBe("2026-12-12T09:30:00.000Z");
    expect(wire.subscribed_institutions_count).toBe(3);
  });

  it("emits the snake_case wire shape with NGN and domain enums", () => {
    const wire = serializeSubscriptionPlan(ROW, 0);

    expect(wire).toMatchObject({
      id: ROW.id,
      plan_code: "ANNUAL-5000",
      plan_name: "Annual 5,000",
      description: "Full-year licence.",
      currency: "NGN",
      billing_interval: PlanBillingInterval.ANNUAL,
      billing_duration_days: 365,
      max_user_capacity: 5000,
      status: PlanStatus.ACTIVE,
      subscribed_institutions_count: 0,
    });
  });

  it("preserves a null description", () => {
    const wire = serializeSubscriptionPlan({ ...ROW, description: null }, 0);
    expect(wire.description).toBeNull();
  });
});
