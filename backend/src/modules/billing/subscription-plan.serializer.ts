import {
  PlanBillingInterval,
  PlanStatus,
  type UUID,
} from "@clario/shared-contracts";

/**
 * F-02 wire serialiser (REST §3 Module A). Domain values are emitted
 * snake_case like the F-01 platform endpoints; the shared
 * `SubscriptionPlanDto` remains the camelCase domain contract.
 *
 * `price_kobo` is stored as PostgreSQL `BIGINT` and therefore arrives as a
 * JS `bigint`; the wire contract is a JSON number of integer kobo (F-02 §G).
 * The create/update schemas cap input at `Number.MAX_SAFE_INTEGER`, so the
 * conversion is exact for every API-written value.
 */

/** The `subscription_plans` columns the F-02 serialiser reads. */
export interface SubscriptionPlanRow {
  id: string;
  plan_code: string;
  plan_name: string;
  description: string | null;
  currency: string;
  price_kobo: bigint;
  billing_interval: string;
  billing_duration_days: number;
  max_user_capacity: number;
  status: string;
  created_at: Date;
  updated_at: Date;
}

/** Wire shape of one subscription plan. */
export interface SubscriptionPlanWire {
  id: UUID;
  plan_code: string;
  plan_name: string;
  description: string | null;
  currency: "NGN";
  price_kobo: number;
  billing_interval: PlanBillingInterval;
  billing_duration_days: number;
  max_user_capacity: number;
  status: PlanStatus;
  subscribed_institutions_count: number;
  created_at_utc: string;
  updated_at_utc: string;
}

export function serializeSubscriptionPlan(
  plan: SubscriptionPlanRow,
  subscribedInstitutionsCount: number,
): SubscriptionPlanWire {
  return {
    id: plan.id,
    plan_code: plan.plan_code,
    plan_name: plan.plan_name,
    description: plan.description,
    currency: "NGN",
    price_kobo: Number(plan.price_kobo),
    billing_interval: plan.billing_interval as PlanBillingInterval,
    billing_duration_days: plan.billing_duration_days,
    max_user_capacity: plan.max_user_capacity,
    status: plan.status as PlanStatus,
    subscribed_institutions_count: subscribedInstitutionsCount,
    created_at_utc: plan.created_at.toISOString(),
    updated_at_utc: plan.updated_at.toISOString(),
  };
}
