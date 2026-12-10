import {
  TenantStatus,
  cursorPaginationQuerySchema,
  ianaTimezoneSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-01 request-boundary schemas (REST §3 Module A). They fix *shape only*:
 * presence, type, length, enum membership and unknown-field rejection. Lookup,
 * uniqueness, the status transition matrix and audit effects stay in the
 * service layer (F-01 §…). Wire fields are snake_case, matching the REST §3
 * examples (D8); the shared `*Dto` interfaces are camelCase domain contracts.
 */

/** `institutions.name` is `VARCHAR(150)` with a case-insensitive unique index. */
const INSTITUTION_NAME_MAX = 150;
/** `institutions.code_slug` is `CITEXT` with a 2–20 length CHECK. */
const CODE_SLUG_MIN = 2;
const CODE_SLUG_MAX = 20;
const CONTACT_NAME_MAX = 120;
const CONTACT_EMAIL_MAX = 254;
const CONTACT_PHONE_MAX = 30;
const COUNTRY_MAX = 60;
const STATUS_REASON_MIN = 10;
const STATUS_REASON_MAX = 500;
const EXPORT_REFERENCE_MIN = 3;
const EXPORT_REFERENCE_MAX = 120;
const EXPORT_JUSTIFICATION_MIN = 10;
const EXPORT_JUSTIFICATION_MAX = 1000;

const contactEmailSchema = z
  .string()
  .trim()
  .max(CONTACT_EMAIL_MAX, `primary_contact_email must be at most ${String(CONTACT_EMAIL_MAX)} characters.`)
  .pipe(z.email("primary_contact_email must be a valid email address."));

/**
 * A tenant may only be *created* in a pre-termination state. `SUSPENDED` /
 * `PENDING_TERMINATION` / `TERMINATED` are reachable later through the status
 * endpoint (D5), never at creation.
 */
const initialTenantStatusSchema = z.enum([
  TenantStatus.PENDING_ACTIVATION,
  TenantStatus.ACTIVE,
]);

/** `POST /api/v1/platform/institutions`. */
export const createInstitutionBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(2, "name must be at least 2 characters.")
      .max(INSTITUTION_NAME_MAX, `name must be at most ${String(INSTITUTION_NAME_MAX)} characters.`),
    code_slug: z
      .string()
      .trim()
      .min(CODE_SLUG_MIN, `code_slug must be at least ${String(CODE_SLUG_MIN)} characters.`)
      .max(CODE_SLUG_MAX, `code_slug must be at most ${String(CODE_SLUG_MAX)} characters.`),
    country: z
      .string()
      .trim()
      .min(1, "country must not be empty.")
      .max(COUNTRY_MAX, `country must be at most ${String(COUNTRY_MAX)} characters.`)
      .default("Nigeria"),
    timezone_iana: ianaTimezoneSchema.default("Africa/Lagos"),
    primary_contact_name: z
      .string()
      .trim()
      .min(1, "primary_contact_name is required.")
      .max(CONTACT_NAME_MAX, `primary_contact_name must be at most ${String(CONTACT_NAME_MAX)} characters.`),
    primary_contact_email: contactEmailSchema,
    primary_contact_phone: z
      .string()
      .trim()
      .max(CONTACT_PHONE_MAX, `primary_contact_phone must be at most ${String(CONTACT_PHONE_MAX)} characters.`)
      .optional(),
    initial_status: initialTenantStatusSchema.default(
      TenantStatus.PENDING_ACTIVATION,
    ),
  })
  .transform((value) => ({
    ...value,
    // The DB stores code_slug as CITEXT; canonicalise display/log casing.
    code_slug: value.code_slug.toUpperCase(),
  }));

export type CreateInstitutionBody = z.infer<typeof createInstitutionBodySchema>;

/**
 * `PATCH /api/v1/platform/institutions/{institution_id}`. `code_slug` is the
 * tenant's stable identity and is not editable here (F-01 update covers name,
 * contact and timezone). At least one mutable field is required.
 */
export const updateInstitutionBodySchema = z
  .strictObject({
    name: z
      .string()
      .trim()
      .min(2, "name must be at least 2 characters.")
      .max(INSTITUTION_NAME_MAX, `name must be at most ${String(INSTITUTION_NAME_MAX)} characters.`)
      .optional(),
    country: z
      .string()
      .trim()
      .min(1, "country must not be empty.")
      .max(COUNTRY_MAX, `country must be at most ${String(COUNTRY_MAX)} characters.`)
      .optional(),
    timezone_iana: ianaTimezoneSchema.optional(),
    primary_contact_name: z
      .string()
      .trim()
      .min(1, "primary_contact_name is required.")
      .max(CONTACT_NAME_MAX, `primary_contact_name must be at most ${String(CONTACT_NAME_MAX)} characters.`)
      .optional(),
    primary_contact_email: contactEmailSchema.optional(),
    primary_contact_phone: z
      .string()
      .trim()
      .max(CONTACT_PHONE_MAX, `primary_contact_phone must be at most ${String(CONTACT_PHONE_MAX)} characters.`)
      .nullable()
      .optional(),
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    "At least one field must be provided.",
  );

export type UpdateInstitutionBody = z.infer<typeof updateInstitutionBodySchema>;

/**
 * `POST /api/v1/platform/institutions/{institution_id}/status` (FR-003, D5).
 * `TERMINATED` is unreachable through this endpoint, and a reason of 10–500
 * characters is mandatory when moving to `SUSPENDED` or `PENDING_TERMINATION`.
 */
export const changeInstitutionStatusBodySchema = z
  .strictObject({
    target_status: z
      .nativeEnum(TenantStatus)
      .refine(
        (value) => value !== TenantStatus.TERMINATED,
        "TERMINATED cannot be set through this endpoint.",
      ),
    reason: z
      .string()
      .trim()
      .min(STATUS_REASON_MIN, `reason must be at least ${String(STATUS_REASON_MIN)} characters.`)
      .max(STATUS_REASON_MAX, `reason must be at most ${String(STATUS_REASON_MAX)} characters.`)
      .optional(),
  })
  .superRefine((value, ctx) => {
    const requiresReason =
      value.target_status === TenantStatus.SUSPENDED ||
      value.target_status === TenantStatus.PENDING_TERMINATION;
    if (requiresReason && value.reason === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["reason"],
        message: `reason is mandatory when target_status is ${value.target_status}.`,
      });
    }
  });

export type ChangeInstitutionStatusBody = z.infer<
  typeof changeInstitutionStatusBodySchema
>;

/**
 * `POST /api/v1/platform/institutions/{institution_id}/exports` (FR-006,
 * FR-024, D7). Both fields are mandatory: the support reference ties the
 * export to a support case, the justification is retained in the immutable
 * audit entry.
 */
export const initiateArchiveExportBodySchema = z.strictObject({
  support_request_reference: z
    .string()
    .trim()
    .min(EXPORT_REFERENCE_MIN, `support_request_reference must be at least ${String(EXPORT_REFERENCE_MIN)} characters.`)
    .max(EXPORT_REFERENCE_MAX, `support_request_reference must be at most ${String(EXPORT_REFERENCE_MAX)} characters.`),
  justification: z
    .string()
    .trim()
    .min(EXPORT_JUSTIFICATION_MIN, `justification must be at least ${String(EXPORT_JUSTIFICATION_MIN)} characters.`)
    .max(EXPORT_JUSTIFICATION_MAX, `justification must be at most ${String(EXPORT_JUSTIFICATION_MAX)} characters.`),
});

export type InitiateArchiveExportBody = z.infer<
  typeof initiateArchiveExportBodySchema
>;

/** `GET /api/v1/platform/institutions` query (FR-005, D8). */
export const listInstitutionsQuerySchema = cursorPaginationQuerySchema.extend({
  // The cursor is the last institution's UUID (D8); reject a malformed value at
  // the boundary rather than letting it reach the query.
  cursor: z.uuid().optional(),
  search: z.string().trim().min(1).optional(),
  status: z.nativeEnum(TenantStatus).optional(),
});

export type ListInstitutionsQuery = z.infer<typeof listInstitutionsQuerySchema>;

/** Shared `{institution_id}` path parameter for the per-tenant endpoints. */
export const institutionIdParamsSchema = z.strictObject({
  institution_id: z.uuid(),
});

export type InstitutionIdParams = z.infer<typeof institutionIdParamsSchema>;
