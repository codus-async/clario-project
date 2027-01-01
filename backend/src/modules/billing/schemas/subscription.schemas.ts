import { SubscriptionStatus } from "@clario/shared-contracts";
import { z } from "zod";

import {
  MAX_GRACE_PERIOD_DAYS,
  MIN_GRACE_PERIOD_DAYS,
} from "../subscription-state.js";

/**
 * F-03/F-04 request-boundary schemas (REST §3 Module A, §4.2 Module B/L).
 * Shape only: presence, type, length, enum membership, integer bounds and
 * unknown-field rejection. Plan selectability, capacity, state transitions
 * and audit effects stay in the service layer. Wire fields are snake_case,
 * matching the F-01/F-02 modules.
 */

const billingLegalNameSchema = z
  .string()
  .trim()
  .min(1, "billing_legal_name is required.")
  .max(200, "billing_legal_name must be at most 200 characters.");

const billingEmailSchema = z
  .email("billing_email must be a valid email address.")
  .max(320, "billing_email must be at most 320 characters.");

const billingAddressSchema = z
  .string()
  .trim()
  .max(1000, "billing_address must be at most 1000 characters.");

const taxRcNumberSchema = z
  .string()
  .trim()
  .max(60, "tax_rc_number must be at most 60 characters.");

const billingContactPhoneSchema = z
  .string()
  .trim()
  .max(30, "billing_contact_phone must be at most 30 characters.");

const billingProfileFields = {
  billing_legal_name: billingLegalNameSchema,
  billing_email: billingEmailSchema,
  billing_address: billingAddressSchema.nullable().optional(),
  tax_rc_number: taxRcNumberSchema.nullable().optional(),
  billing_contact_phone: billingContactPhoneSchema.nullable().optional(),
};

const gracePeriodDaysSchema = z
  .number()
  .int("grace period days must be an integer.")
  .min(
    MIN_GRACE_PERIOD_DAYS,
    `grace period days must be at least ${String(MIN_GRACE_PERIOD_DAYS)}.`,
  )
  .max(
    MAX_GRACE_PERIOD_DAYS,
    `grace period days must be at most ${String(MAX_GRACE_PERIOD_DAYS)}.`,
  );

const isoDateTimeSchema = z.iso.datetime({
  message: "must be an ISO-8601 UTC timestamp.",
});

/** OD-06 permission-matrix toggles (FR-017); every toggle is optional. */
const permissionMatrixSchema = z.strictObject({
  allow_academic_writes: z.boolean().optional(),
  allow_academic_reads: z.boolean().optional(),
  allow_billing_portal: z.boolean().optional(),
  show_warning_banner: z.boolean().optional(),
});

export type PermissionMatrixInput = z.infer<typeof permissionMatrixSchema>;

/** `GET /platform/subscriptions` filters (FR-010). */
export const listSubscriptionsQuerySchema = z.strictObject({
  status: z.nativeEnum(SubscriptionStatus).optional(),
  plan_id: z.uuid().optional(),
  renewal_after: isoDateTimeSchema.optional(),
  renewal_before: isoDateTimeSchema.optional(),
});
export type ListSubscriptionsQuery = z.infer<
  typeof listSubscriptionsQuerySchema
>;

/**
 * `POST /platform/institutions/{institution_id}/subscription` — assign or
 * change the institution's plan (FR-010/FR-013 manual equivalent until
 * F-67). `activate` records an offline/manual payment: the subscription
 * starts `ACTIVE` for the supplied period, or the plan's billing duration
 * from `current_period_start` (default now) when no end is supplied.
 * Without `activate` it parks in `PENDING_PAYMENT`.
 */
export const assignSubscriptionBodySchema = z
  .strictObject({
    plan_id: z.uuid(),
    activate: z.boolean().default(false),
    current_period_start: isoDateTimeSchema.optional(),
    current_period_end: isoDateTimeSchema.optional(),
    reason: z.string().trim().min(1).max(500).optional(),
    ...billingProfileFields,
  })
  .refine(
    (value) =>
      value.current_period_start === undefined ||
      value.current_period_end === undefined ||
      new Date(value.current_period_end) > new Date(value.current_period_start),
    {
      message: "current_period_end must be after current_period_start.",
      path: ["current_period_end"],
    },
  );
export type AssignSubscriptionBody = z.infer<
  typeof assignSubscriptionBodySchema
>;

/**
 * `POST /platform/subscriptions/{subscription_id}/status` — manual
 * lifecycle transition. `GRACE_PERIOD` is rejected here: it is entered
 * only by the clock (FR-016). Activating/renewing may carry a new period;
 * otherwise the plan duration from `current_period_start` (default now)
 * applies.
 */
export const changeSubscriptionStatusBodySchema = z
  .strictObject({
    target_status: z.enum([
      SubscriptionStatus.ACTIVE,
      SubscriptionStatus.EXPIRED,
      SubscriptionStatus.CANCELLED,
    ]),
    reason: z.string().trim().min(1).max(500).optional(),
    current_period_start: isoDateTimeSchema.optional(),
    current_period_end: isoDateTimeSchema.optional(),
  })
  .refine(
    (value) =>
      value.current_period_start === undefined ||
      value.current_period_end === undefined ||
      new Date(value.current_period_end) > new Date(value.current_period_start),
    {
      message: "current_period_end must be after current_period_start.",
      path: ["current_period_end"],
    },
  );
export type ChangeSubscriptionStatusBody = z.infer<
  typeof changeSubscriptionStatusBodySchema
>;

/** `PUT .../billing-profile` and `PUT /institution/billing/profile` (FR-012). */
export const updateBillingProfileBodySchema = z.strictObject(
  billingProfileFields,
);
export type UpdateBillingProfileBody = z.infer<
  typeof updateBillingProfileBodySchema
>;

/** `PUT /platform/settings/grace-period` (FR-015, FR-017, AC-F04-02). */
export const updateGracePeriodSettingsBodySchema = z.strictObject({
  default_grace_period_days: gracePeriodDaysSchema,
  grace_period_permissions: permissionMatrixSchema.optional(),
  expired_permissions: permissionMatrixSchema.optional(),
});
export type UpdateGracePeriodSettingsBody = z.infer<
  typeof updateGracePeriodSettingsBodySchema
>;

/**
 * `PUT /platform/subscriptions/{subscription_id}/grace-override` (FR-015).
 * `null` clears the override; either way a justification (10–300 chars,
 * F-04 §D) is mandatory.
 */
export const graceOverrideBodySchema = z.strictObject({
  override_grace_period_days: gracePeriodDaysSchema.nullable(),
  justification: z
    .string()
    .trim()
    .min(10, "justification must be at least 10 characters.")
    .max(300, "justification must be at most 300 characters."),
});
export type GraceOverrideBody = z.infer<typeof graceOverrideBodySchema>;

/**
 * `POST /institution/billing/subscription/select-plan` (FR-013 minus the
 * F-67 payment initiation): selects an ACTIVE plan and parks the
 * subscription in `PENDING_PAYMENT`. Billing fields are required only when
 * no subscription (and therefore no billing profile) exists yet; the
 * service enforces that.
 */
export const selectPlanBodySchema = z.strictObject({
  plan_id: z.uuid(),
  billing_legal_name: billingLegalNameSchema.optional(),
  billing_email: billingEmailSchema.optional(),
  billing_address: billingAddressSchema.nullable().optional(),
  tax_rc_number: taxRcNumberSchema.nullable().optional(),
  billing_contact_phone: billingContactPhoneSchema.nullable().optional(),
});
export type SelectPlanBody = z.infer<typeof selectPlanBodySchema>;

export const subscriptionIdParamsSchema = z.strictObject({
  subscription_id: z.uuid(),
});
export type SubscriptionIdParams = z.infer<typeof subscriptionIdParamsSchema>;

export const institutionIdParamsSchema = z.strictObject({
  institution_id: z.uuid(),
});
export type InstitutionIdParams = z.infer<typeof institutionIdParamsSchema>;
