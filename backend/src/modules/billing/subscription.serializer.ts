import {
  PlanBillingInterval,
  PlanStatus,
  SubscriptionStatus,
  type UUID,
} from "@clario/shared-contracts";

/**
 * F-03/F-04 wire serialisers (REST §3 Module A, §4.2 Module B/L). Snake_case
 * like the F-01/F-02 endpoints; the shared
 * `InstitutionalSubscriptionDetailDto` remains the camelCase domain
 * contract. `contracted_price_kobo` is BIGINT in PostgreSQL and a JSON
 * number of integer kobo on the wire (plan prices are capped at
 * `Number.MAX_SAFE_INTEGER` at the F-02 boundary, so this is exact).
 */

export interface SubscriptionRow {
  id: string;
  institution_id: string;
  plan_id: string;
  contracted_price_kobo: bigint;
  contracted_max_users: number;
  subscription_status: string;
  current_period_start: Date | null;
  current_period_end: Date | null;
  override_grace_period_days: number | null;
  override_justification: string | null;
  grace_period_end: Date | null;
  billing_legal_name: string;
  billing_email: string;
  billing_address: string | null;
  tax_rc_number: string | null;
  billing_contact_phone: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface SubscriptionPlanSummaryRow {
  id: string;
  plan_code: string;
  plan_name: string;
  currency: string;
  price_kobo: bigint;
  billing_interval: string;
  billing_duration_days: number;
  max_user_capacity: number;
  status: string;
}

export interface SubscriptionWire {
  id: UUID;
  institution_id: UUID;
  institution_name: string;
  institution_code_slug: string;
  plan: {
    id: UUID;
    plan_code: string;
    plan_name: string;
    currency: "NGN";
    price_kobo: number;
    billing_interval: PlanBillingInterval;
    billing_duration_days: number;
    max_user_capacity: number;
    status: PlanStatus;
  };
  contracted_price_kobo: number;
  contracted_max_users: number;
  current_active_users: number;
  subscription_status: SubscriptionStatus;
  current_period_start_utc: string | null;
  current_period_end_utc: string | null;
  grace_period_end_utc: string | null;
  /** Whole days until grace ends; null outside GRACE_PERIOD. */
  grace_period_days_remaining: number | null;
  /** True when expiry/grace warning banner should show (F-03 §D). */
  expiry_warning: boolean;
  effective_grace_period_days: number;
  override_grace_period_days: number | null;
  override_justification: string | null;
  billing_legal_name: string;
  billing_email: string;
  billing_address: string | null;
  tax_rc_number: string | null;
  billing_contact_phone: string | null;
  created_at_utc: string;
  updated_at_utc: string;
}

export interface PaymentTransactionWire {
  id: UUID;
  plan_id: UUID;
  idempotency_reference: string;
  currency: "NGN";
  expected_amount_kobo: number;
  paid_amount_kobo: number | null;
  status: string;
  gateway_provider: string;
  created_at_utc: string;
  updated_at_utc: string;
}

export interface PaymentTransactionRow {
  id: string;
  plan_id: string;
  idempotency_reference: string;
  expected_amount_kobo: bigint;
  paid_amount_kobo: bigint | null;
  status: string;
  gateway_provider: string;
  initiated_at: Date;
  verified_at: Date | null;
}

const EXPIRY_WARNING_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

export function serializeSubscription(input: {
  subscription: SubscriptionRow;
  plan: SubscriptionPlanSummaryRow;
  institutionName: string;
  institutionCodeSlug: string;
  currentActiveUsers: number;
  effectiveGracePeriodDays: number;
  now: Date;
}): SubscriptionWire {
  const row = input.subscription;
  const status = row.subscription_status as SubscriptionStatus;
  const graceDaysRemaining =
    status === SubscriptionStatus.GRACE_PERIOD && row.grace_period_end !== null
      ? Math.max(
          0,
          Math.ceil(
            (row.grace_period_end.getTime() - input.now.getTime()) /
              (24 * 60 * 60 * 1000),
          ),
        )
      : null;
  const expiryWarning =
    status === SubscriptionStatus.GRACE_PERIOD ||
    (status === SubscriptionStatus.ACTIVE &&
      row.current_period_end !== null &&
      row.current_period_end.getTime() - input.now.getTime() <=
        EXPIRY_WARNING_WINDOW_MS);

  return {
    id: row.id,
    institution_id: row.institution_id,
    institution_name: input.institutionName,
    institution_code_slug: input.institutionCodeSlug,
    plan: {
      id: input.plan.id,
      plan_code: input.plan.plan_code,
      plan_name: input.plan.plan_name,
      currency: "NGN",
      price_kobo: Number(input.plan.price_kobo),
      billing_interval: input.plan.billing_interval as PlanBillingInterval,
      billing_duration_days: input.plan.billing_duration_days,
      max_user_capacity: input.plan.max_user_capacity,
      status: input.plan.status as PlanStatus,
    },
    contracted_price_kobo: Number(row.contracted_price_kobo),
    contracted_max_users: row.contracted_max_users,
    current_active_users: input.currentActiveUsers,
    subscription_status: status,
    current_period_start_utc: row.current_period_start?.toISOString() ?? null,
    current_period_end_utc: row.current_period_end?.toISOString() ?? null,
    grace_period_end_utc: row.grace_period_end?.toISOString() ?? null,
    grace_period_days_remaining: graceDaysRemaining,
    expiry_warning: expiryWarning,
    effective_grace_period_days: input.effectiveGracePeriodDays,
    override_grace_period_days: row.override_grace_period_days,
    override_justification: row.override_justification,
    billing_legal_name: row.billing_legal_name,
    billing_email: row.billing_email,
    billing_address: row.billing_address,
    tax_rc_number: row.tax_rc_number,
    billing_contact_phone: row.billing_contact_phone,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}

export function serializePaymentTransaction(
  row: PaymentTransactionRow,
): PaymentTransactionWire {
  return {
    id: row.id,
    plan_id: row.plan_id,
    idempotency_reference: row.idempotency_reference,
    currency: "NGN",
    expected_amount_kobo: Number(row.expected_amount_kobo),
    paid_amount_kobo:
      row.paid_amount_kobo === null ? null : Number(row.paid_amount_kobo),
    status: row.status,
    gateway_provider: row.gateway_provider,
    created_at_utc: row.initiated_at.toISOString(),
    updated_at_utc: (row.verified_at ?? row.initiated_at).toISOString(),
  };
}

export interface GracePeriodSettingsWire {
  default_grace_period_days: number;
  grace_period_permissions: Record<string, boolean>;
  expired_permissions: Record<string, boolean>;
  updated_by_actor_id: UUID | null;
  updated_at_utc: string;
}

export function serializeGracePeriodSettings(row: {
  default_grace_period_days: number;
  grace_period_permissions_jsonb: unknown;
  expired_permissions_jsonb: unknown;
  updated_by_actor_id: string | null;
  updated_at: Date;
}): GracePeriodSettingsWire {
  return {
    default_grace_period_days: row.default_grace_period_days,
    grace_period_permissions: booleanRecord(row.grace_period_permissions_jsonb),
    expired_permissions: booleanRecord(row.expired_permissions_jsonb),
    updated_by_actor_id: row.updated_by_actor_id,
    updated_at_utc: row.updated_at.toISOString(),
  };
}

function booleanRecord(value: unknown): Record<string, boolean> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "boolean") {
      result[key] = entry;
    }
  }
  return result;
}
