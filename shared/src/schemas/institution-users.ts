import { z } from "zod";

import { RoleCode } from "../enums/contracts.js";

import {
  guardianConsentStatusSchema,
  institutionalRoleCodeSchema,
  userAccountStatusSchema,
} from "./domain-enums.js";
import { cursorPaginationMetaSchema } from "./pagination.js";
import { isoDateTimeUtcSchema } from "./scalars.js";

/**
 * F-13 shared DTO schemas (Module B). These mirror the camelCase
 * `InstitutionalUserDto` / `CreateInstitutionalUserRequestDto` contracts so
 * client and backend validate the same shapes; the HTTP wire format stays
 * snake_case (REST Module B), serialised by the backend institution module.
 */

const uuidSchema = z.uuid();

/** `users.full_name` / `guardian_name` are VARCHAR(120); F-13 §D floor is 2. */
const fullNameSchema = z.string().trim().min(2).max(120);
const emailSchema = z.string().trim().max(254).pipe(z.email());
/** Staff/matric number: CITEXT, required for tenant users (schema CHECK). */
const institutionalIdNumberSchema = z.string().trim().min(1).max(100);

export const institutionalUserDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  fullName: fullNameSchema,
  email: emailSchema,
  institutionalIdNumber: institutionalIdNumberSchema,
  primaryDepartmentId: uuidSchema.nullable(),
  primaryDepartmentName: z.string().nullable(),
  accountStatus: userAccountStatusSchema,
  assignedRoles: z.array(institutionalRoleCodeSchema),
  mfaRequired: z.boolean(),
  mfaEnrolled: z.boolean(),
  isUnder18: z.boolean(),
  guardianName: z.string().max(120).nullable(),
  guardianEmail: emailSchema.nullable(),
  guardianConsentStatus: guardianConsentStatusSchema,
  lastLoginAtUtc: isoDateTimeUtcSchema.nullable(),
  invitationExpiresAtUtc: isoDateTimeUtcSchema.nullable(),
  createdAtUtc: isoDateTimeUtcSchema,
  updatedAtUtc: isoDateTimeUtcSchema,
});
export type InstitutionalUserDtoInput = z.infer<
  typeof institutionalUserDtoSchema
>;

/** `GET /institution/users` page (cursor = last row's user id). */
export const institutionalUserListDtoSchema = z.object({
  items: z.array(institutionalUserDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type InstitutionalUserListDtoInput = z.infer<
  typeof institutionalUserListDtoSchema
>;

/**
 * A complete institutional role set (FR-045): one or more of the five
 * institutional roles, never PLATFORM_ADMIN, duplicate-free, STUDENT mutually
 * exclusive with staff/admin roles (FR-046). Used for initial roles at
 * creation (FR-038) and for the F-14 full-replacement role update; an empty
 * set is invalid because a roleless account cannot sign in (removing all
 * access is deactivation, F-13).
 */
export const institutionalRoleSetSchema = z
  .array(institutionalRoleCodeSchema)
  .min(1)
  .max(5)
  .refine((roles) => new Set(roles).size === roles.length, {
    message: "roles must not contain duplicates.",
  })
  .refine(
    (roles) => !(roles.includes(RoleCode.STUDENT) && roles.length > 1),
    {
      message:
        "STUDENT cannot be combined with staff/admin roles (FR-046).",
    },
  );
export type InstitutionalRoleSet = z.infer<typeof institutionalRoleSetSchema>;

/** Initial roles for a new institutional user (FR-038). */
export const initialRolesSchema = institutionalRoleSetSchema;

export const createInstitutionalUserRequestDtoSchema = z.object({
  fullName: fullNameSchema,
  email: emailSchema,
  institutionalIdNumber: institutionalIdNumberSchema,
  primaryDepartmentId: uuidSchema.nullable().optional(),
  initialRoles: initialRolesSchema,
  isUnder18: z.boolean().default(false),
  guardianName: fullNameSchema.nullable().optional(),
  guardianEmail: emailSchema.nullable().optional(),
  guardianConsentStatus: guardianConsentStatusSchema.optional(),
});
export type CreateInstitutionalUserRequestDtoInput = z.infer<
  typeof createInstitutionalUserRequestDtoSchema
>;

/**
 * `PUT /institution/users/{id}/roles` (FR-045): full replacement of the
 * user's institutional role set — `roles` is the complete desired set, so
 * assign/revoke are the diff against the current set and repeating the same
 * request is a no-op. The response is the updated institutional user DTO.
 */
export const replaceInstitutionalUserRolesRequestDtoSchema = z.object({
  roles: institutionalRoleSetSchema,
});
export type ReplaceInstitutionalUserRolesRequestDtoInput = z.infer<
  typeof replaceInstitutionalUserRolesRequestDtoSchema
>;

/** `POST /institution/users/{id}/recovery-assist` actions (FR-044). */
export const recoveryAssistActionSchema = z.enum([
  "PASSWORD_RESET",
  "CLEAR_LOCKOUT",
  "RESEND_INVITATION",
]);
export type RecoveryAssistAction = z.infer<typeof recoveryAssistActionSchema>;

export const recoveryAssistResultDtoSchema = z.object({
  userId: uuidSchema,
  accountStatus: userAccountStatusSchema,
  actionTaken: z.enum([
    "PASSWORD_RESET_EMAIL_QUEUED",
    "LOCKOUT_CLEARED",
    "INVITATION_RESENT",
  ]),
  expiresAtUtc: isoDateTimeUtcSchema.nullable(),
});
export type RecoveryAssistResultDtoInput = z.infer<
  typeof recoveryAssistResultDtoSchema
>;

/**
 * F-13 bulk CSV import (FR-038, AC-F13-01/03). The CSV contract: UTF-8,
 * header row required, columns may appear in any order. Required columns are
 * `full_name`, `email`, `institutional_id`, `department_code`,
 * `initial_roles`, `is_under_18`; optional columns are `guardian_name`,
 * `guardian_email`, `guardian_consent_status`. Affiliation is department-only
 * (there is no programme column on `users`; programme arrives with Slice 4
 * cohort registration), so a `programme_code` column is rejected explicitly.
 * `initial_roles` is a pipe-separated list of role codes (e.g.
 * `PROJECT_SUPERVISOR|PROJECT_EXAMINER`), consistent with the single-create
 * list decision. `is_under_18` accepts true/false/yes/no/1/0.
 */
export const BULK_USER_IMPORT_MAX_ROWS = 1000;
/** 2 MiB: ~2 KB per row at the 1,000-row cap, generous for names/emails. */
export const BULK_USER_IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const BULK_USER_IMPORT_REQUIRED_COLUMNS = [
  "full_name",
  "email",
  "institutional_id",
  "department_code",
  "initial_roles",
  "is_under_18",
] as const;
export const BULK_USER_IMPORT_OPTIONAL_COLUMNS = [
  "guardian_name",
  "guardian_email",
  "guardian_consent_status",
] as const;

export const bulkUserImportRowErrorSchema = z.object({
  /** Physical CSV line number (header is line 1); null for file-level errors. */
  row: z.number().int().positive().nullable(),
  field: z.string().min(1),
  code: z.string().min(1),
  message: z.string().min(1),
});
export type BulkUserImportRowError = z.infer<
  typeof bulkUserImportRowErrorSchema
>;

export const bulkUserImportCapacitySchema = z.object({
  countedUsers: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  requestedUsers: z.number().int().nonnegative(),
});
export type BulkUserImportCapacity = z.infer<
  typeof bulkUserImportCapacitySchema
>;

/**
 * Validation preview (dry-run) and atomic import result. The report never
 * echoes submitted cell values, so it is safe to render or download without
 * spreadsheet formula-injection risk.
 */
export const bulkUserImportReportDtoSchema = z.object({
  dryRun: z.boolean(),
  valid: z.boolean(),
  totalRows: z.number().int().nonnegative(),
  validRows: z.number().int().nonnegative(),
  errorRows: z.number().int().nonnegative(),
  errors: z.array(bulkUserImportRowErrorSchema),
  capacity: bulkUserImportCapacitySchema,
  importId: uuidSchema.nullable(),
  createdCount: z.number().int().nonnegative(),
  createdUserIds: z.array(uuidSchema),
});
export type BulkUserImportReportDtoInput = z.infer<
  typeof bulkUserImportReportDtoSchema
>;
