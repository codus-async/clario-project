import { PlanBillingInterval, PlanStatus } from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-02 request-boundary schemas (REST §3 Module A). They fix *shape only*:
 * presence, type, length, enum membership, integer bounds and unknown-field
 * rejection. Uniqueness, status transitions and audit effects stay in the
 * service layer. Wire fields are snake_case, matching the F-01 platform module
 * and the REST examples; the shared `SubscriptionPlanDto` stays camelCase.
 */

/** `subscription_plans.plan_code` is `CITEXT` with a 2–30 length CHECK. */
const PLAN_CODE_MIN = 2;
const PLAN_CODE_MAX = 30;
/** `subscription_plans.plan_name` is `VARCHAR(120)` with a unique constraint. */
const PLAN_NAME_MIN = 1;
const PLAN_NAME_MAX = 120;
/** `description` is `TEXT`; cap the boundary so a single row cannot arrive unbounded. */
const DESCRIPTION_MAX = 2000;
/** `max_user_capacity` CHECK is 1..5000 for the MVP launch ceiling. */
const MAX_USER_CAPACITY_MIN = 1;
const MAX_USER_CAPACITY_MAX = 5000;
/** PostgreSQL `INT` upper bound; the DB also requires `billing_duration_days > 0`. */
const POSTGRES_INT_MAX = 2_147_483_647;

/**
 * A plan is created as `DRAFT` or `ACTIVE`; `ARCHIVED` is only reachable through
 * the update endpoint, so creation cannot start retired (FR-007, AC-F02-01).
 */
const initialPlanStatusSchema = z.enum([PlanStatus.DRAFT, PlanStatus.ACTIVE]);

const planCodeSchema = z
  .string()
  .trim()
  .min(PLAN_CODE_MIN, `plan_code must be at least ${String(PLAN_CODE_MIN)} characters.`)
  .max(PLAN_CODE_MAX, `plan_code must be at most ${String(PLAN_CODE_MAX)} characters.`);

const planNameSchema = z
  .string()
  .trim()
  .min(PLAN_NAME_MIN, "plan_name is required.")
  .max(PLAN_NAME_MAX, `plan_name must be at most ${String(PLAN_NAME_MAX)} characters.`);

const descriptionSchema = z
  .string()
  .trim()
  .max(DESCRIPTION_MAX, `description must be at most ${String(DESCRIPTION_MAX)} characters.`);

const priceKoboSchema = z
  .number()
  .int("price_kobo must be an integer number of kobo.")
  .min(0, "price_kobo must be greater than or equal to 0.")
  .max(Number.MAX_SAFE_INTEGER, "price_kobo is too large.");

const billingDurationDaysSchema = z
  .number()
  .int("billing_duration_days must be an integer.")
  .min(1, "billing_duration_days must be greater than 0.")
  .max(POSTGRES_INT_MAX, "billing_duration_days is out of range.");

const maxUserCapacitySchema = z
  .number()
  .int("max_user_capacity must be an integer.")
  .min(MAX_USER_CAPACITY_MIN, `max_user_capacity must be at least ${String(MAX_USER_CAPACITY_MIN)}.`)
  .max(MAX_USER_CAPACITY_MAX, `max_user_capacity must be at most ${String(MAX_USER_CAPACITY_MAX)}.`);

/** `POST /api/v1/platform/subscription-plans` (FR-007, AC-F02-01). */
export const createSubscriptionPlanBodySchema = z
  .strictObject({
    plan_code: planCodeSchema,
    plan_name: planNameSchema,
    description: descriptionSchema.nullable().optional(),
    price_kobo: priceKoboSchema,
    billing_interval: z.nativeEnum(PlanBillingInterval),
    billing_duration_days: billingDurationDaysSchema,
    max_user_capacity: maxUserCapacitySchema,
    status: initialPlanStatusSchema.default(PlanStatus.DRAFT),
  })
  .transform((value) => ({
    ...value,
    // The DB stores plan_code as CITEXT; canonicalise display/log casing.
    plan_code: value.plan_code.toUpperCase(),
  }));

export type CreateSubscriptionPlanBody = z.infer<
  typeof createSubscriptionPlanBodySchema
>;

/**
 * `PATCH /api/v1/platform/subscription-plans/{plan_id}` (FR-008, FR-009).
 * Every field is optional; at least one must be present. `ARCHIVED` is a
 * status value here, not a delete.
 */
export const updateSubscriptionPlanBodySchema = z
  .strictObject({
    plan_code: planCodeSchema.optional(),
    plan_name: planNameSchema.optional(),
    description: descriptionSchema.nullable().optional(),
    price_kobo: priceKoboSchema.optional(),
    billing_interval: z.nativeEnum(PlanBillingInterval).optional(),
    billing_duration_days: billingDurationDaysSchema.optional(),
    max_user_capacity: maxUserCapacitySchema.optional(),
    status: z.nativeEnum(PlanStatus).optional(),
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    "At least one field must be provided.",
  )
  .transform((value) =>
    value.plan_code === undefined
      ? value
      : { ...value, plan_code: value.plan_code.toUpperCase() },
  );

export type UpdateSubscriptionPlanBody = z.infer<
  typeof updateSubscriptionPlanBodySchema
>;

/** Shared `{plan_id}` path parameter. */
export const planIdParamsSchema = z.strictObject({
  plan_id: z.uuid(),
});

export type PlanIdParams = z.infer<typeof planIdParamsSchema>;
