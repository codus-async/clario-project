import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  GuardianConsentStatus,
  RoleCode,
  UserAccountStatus,
  institutionalRoleCodeSchema,
  recoveryAssistActionSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-13 request-boundary schemas (REST §4.1 Module B). Shape only: presence,
 * type, length, enum membership, role compatibility and unknown-field
 * rejection — so a client can never smuggle `institution_id` (tenant comes
 * from the session, BR-01) or an account status. Capacity (FR-039), global
 * email / per-institution institutional-ID uniqueness, department tenancy,
 * guardian-consent consistency and audit effects stay in the service layer.
 * Wire fields are snake_case, matching the F-09–F-12 schemas; shared DTOs
 * stay camelCase.
 */

/** `users.full_name` / `guardian_name` are VARCHAR(120); F-13 §D floor is 2. */
const FULL_NAME_MIN = 2;
const FULL_NAME_MAX = 120;
const EMAIL_MAX = 254;
/** Staff/matric number is CITEXT; bound it at the boundary. */
const INSTITUTIONAL_ID_MAX = 100;
const SEARCH_MAX = 120;

const fullNameSchema = z
  .string()
  .trim()
  .min(
    FULL_NAME_MIN,
    `full_name must be at least ${String(FULL_NAME_MIN)} characters.`,
  )
  .max(
    FULL_NAME_MAX,
    `full_name must be at most ${String(FULL_NAME_MAX)} characters.`,
  );

const guardianNameSchema = z
  .string()
  .trim()
  .min(
    FULL_NAME_MIN,
    `guardian_name must be at least ${String(FULL_NAME_MIN)} characters.`,
  )
  .max(
    FULL_NAME_MAX,
    `guardian_name must be at most ${String(FULL_NAME_MAX)} characters.`,
  );

function emailSchema(field: string) {
  return z
    .string()
    .trim()
    .max(EMAIL_MAX, `${field} must be at most ${String(EMAIL_MAX)} characters.`)
    .pipe(z.email(`${field} must be a valid email address.`));
}

const institutionalIdNumberSchema = z
  .string()
  .trim()
  .min(1, "institutional_id_number is required.")
  .max(
    INSTITUTIONAL_ID_MAX,
    `institutional_id_number must be at most ${String(INSTITUTIONAL_ID_MAX)} characters.`,
  );

/**
 * A complete institutional role set (FR-045): one or more institutional
 * roles, never PLATFORM_ADMIN, STUDENT never mixed with staff/admin roles
 * (FR-046), no duplicates, never empty (a roleless account cannot sign in;
 * removing all access is deactivation). Used for initial roles at creation
 * (FR-038) and the F-14 full-replacement update.
 */
function roleSetSchema(field: string) {
  return z
    .array(institutionalRoleCodeSchema)
    .min(1, `${field} must contain at least one role.`)
    .max(5, `${field} must contain at most five roles.`)
    .refine((roles) => new Set(roles).size === roles.length, {
      message: `${field} must not contain duplicates.`,
    })
    .refine(
      (roles) => !(roles.includes(RoleCode.STUDENT) && roles.length > 1),
      {
        message: `${field} cannot combine STUDENT with staff/admin roles (FR-046).`,
      },
    );
}

const initialRolesSchema = roleSetSchema("initial_roles");

const guardianConsentStatusSchema = z.enum(GuardianConsentStatus);

function atLeastOneField<T extends Record<string, unknown>>(
  schema: z.ZodType<T>,
) {
  return schema.refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    "At least one field must be provided.",
  );
}

/** `GET /institution/users` (F-13 §D directory: search + status/role/department filters). */
export const listInstitutionUsersQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(SEARCH_MAX).optional(),
  status: z.enum(UserAccountStatus).optional(),
  role: institutionalRoleCodeSchema.optional(),
  department_id: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce
    .number()
    .int("limit must be an integer.")
    .min(1, "limit must be at least 1.")
    .max(
      CURSOR_PAGINATION_MAX_LIMIT,
      `limit must be at most ${String(CURSOR_PAGINATION_MAX_LIMIT)}.`,
    )
    .default(CURSOR_PAGINATION_DEFAULT_LIMIT),
});
export type ListInstitutionUsersQuery = z.infer<
  typeof listInstitutionUsersQuerySchema
>;

/** `POST /institution/users` (FR-038, FR-040, FR-041). */
export const createInstitutionUserBodySchema = z.strictObject({
  full_name: fullNameSchema,
  email: emailSchema("email"),
  institutional_id_number: institutionalIdNumberSchema,
  primary_department_id: z.uuid().nullable().optional(),
  initial_roles: initialRolesSchema,
  is_under_18: z.boolean().default(false),
  guardian_name: guardianNameSchema.nullable().optional(),
  guardian_email: emailSchema("guardian_email").nullable().optional(),
  guardian_consent_status: guardianConsentStatusSchema.optional(),
});
export type CreateInstitutionUserBody = z.infer<
  typeof createInstitutionUserBodySchema
>;

/**
 * `PUT /institution/users/{user_id}/roles` (FR-045–FR-048): full replacement
 * of the user's institutional role set. `roles` is the complete desired
 * set — assign/revoke are the diff against the current set, so repeating
 * the same request is a no-op. Guards (self/last-IA, coordinator
 * appointments, supervisor record, account status) stay in the service.
 */
export const replaceInstitutionUserRolesBodySchema = z.strictObject({
  roles: roleSetSchema("roles"),
});
export type ReplaceInstitutionUserRolesBody = z.infer<
  typeof replaceInstitutionUserRolesBodySchema
>;

/**
 * `PATCH /institution/users/{user_id}` (FR-041, FR-042). Roles and account
 * status are deliberately absent: roles are F-14, status changes go through
 * the deactivate endpoint.
 */
export const updateInstitutionUserBodySchema = atLeastOneField(
  z.strictObject({
    full_name: fullNameSchema.optional(),
    email: emailSchema("email").optional(),
    institutional_id_number: institutionalIdNumberSchema.optional(),
    primary_department_id: z.uuid().nullable().optional(),
    is_under_18: z.boolean().optional(),
    guardian_name: guardianNameSchema.nullable().optional(),
    guardian_email: emailSchema("guardian_email").nullable().optional(),
    guardian_consent_status: guardianConsentStatusSchema.optional(),
  }),
);
export type UpdateInstitutionUserBody = z.infer<
  typeof updateInstitutionUserBodySchema
>;

/** Shared `{user_id}` path parameter for the per-user endpoints. */
export const institutionUserIdParamsSchema = z.strictObject({
  user_id: z.uuid(),
});
export type InstitutionUserIdParams = z.infer<
  typeof institutionUserIdParamsSchema
>;

/** `POST /institution/users/{user_id}/deactivate` takes no fields (FR-043). */
export const deactivateInstitutionUserBodySchema = z.strictObject({});
export type DeactivateInstitutionUserBody = z.infer<
  typeof deactivateInstitutionUserBodySchema
>;

/**
 * `POST /institution/users/{user_id}/recovery-assist` (FR-044). `action` is
 * optional: omitted, the service infers it from account status (INVITED →
 * resend invitation, ACTIVE → password-reset email).
 */
export const recoveryAssistBodySchema = z.strictObject({
  action: recoveryAssistActionSchema.optional(),
});
export type RecoveryAssistBody = z.infer<typeof recoveryAssistBodySchema>;

/**
 * `POST /institution/users/bulk-import` query (FR-038). Dry-run is a query
 * flag, not a form field, so the multipart body carries exactly one file
 * part and nothing else; the wizard's preview step is `?dry_run=true`, the
 * confirm step repeats the upload without it (stateless, no server-side
 * staging of uploaded personal data).
 */
export const bulkImportUsersQuerySchema = z.strictObject({
  dry_run: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});
export type BulkImportUsersQuery = z.infer<typeof bulkImportUsersQuerySchema>;

/**
 * One parsed CSV data row, after cell-level decoding (pipe-separated roles,
 * boolean flag, empty optional cells as null). Field rules are identical to
 * single-create (`createInstitutionUserBodySchema`) except affiliation is a
 * department *code* resolved by the service, and the institutional ID column
 * is named `institutional_id` in the CSV contract.
 */
export const bulkImportUserRowSchema = z.strictObject({
  full_name: fullNameSchema,
  email: emailSchema("email"),
  institutional_id: institutionalIdNumberSchema,
  department_code: z
    .string()
    .trim()
    .min(1, "department_code must not be empty when provided.")
    .max(20, "department_code must be at most 20 characters.")
    .nullable(),
  initial_roles: initialRolesSchema,
  is_under_18: z.boolean(),
  guardian_name: guardianNameSchema.nullable(),
  guardian_email: emailSchema("guardian_email").nullable(),
  guardian_consent_status: guardianConsentStatusSchema.optional(),
});
export type BulkImportUserRow = z.infer<typeof bulkImportUserRowSchema>;
