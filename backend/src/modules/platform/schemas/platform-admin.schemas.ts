import { z } from "zod";

/**
 * F-05 request-boundary schemas (REST §3 Module A). Shape only: presence,
 * type, length and unknown-field rejection. Uniqueness, the self/last-admin
 * rules and audit effects stay in the service layer. Wire fields are
 * snake_case, matching the F-01 schemas.
 */

/** `users.full_name` is `VARCHAR(120)`; F-05 §D bounds names to 2–100. */
const FULL_NAME_MIN = 2;
const FULL_NAME_MAX = 100;
const EMAIL_MAX = 254;

const emailSchema = z
  .string()
  .trim()
  .max(EMAIL_MAX, `email must be at most ${String(EMAIL_MAX)} characters.`)
  .pipe(z.email("email must be a valid email address."));

/** `POST /api/v1/platform/admins/invite` (FR-018). */
export const invitePlatformAdminBodySchema = z.strictObject({
  full_name: z
    .string()
    .trim()
    .min(FULL_NAME_MIN, `full_name must be at least ${String(FULL_NAME_MIN)} characters.`)
    .max(FULL_NAME_MAX, `full_name must be at most ${String(FULL_NAME_MAX)} characters.`),
  email: emailSchema,
});

export type InvitePlatformAdminBody = z.infer<
  typeof invitePlatformAdminBodySchema
>;

/** Shared `{user_id}` path parameter for the per-admin endpoints. */
export const platformAdminIdParamsSchema = z.strictObject({
  user_id: z.uuid(),
});

export type PlatformAdminIdParams = z.infer<
  typeof platformAdminIdParamsSchema
>;

/** `POST /api/v1/platform/admins/{user_id}/deactivate` takes no fields. */
export const deactivatePlatformAdminBodySchema = z.strictObject({});

export type DeactivatePlatformAdminBody = z.infer<
  typeof deactivatePlatformAdminBodySchema
>;
