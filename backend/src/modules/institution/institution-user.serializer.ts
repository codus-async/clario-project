import type {
  GuardianConsentStatus,
  InstitutionalRoleCode,
  UUID,
  UserAccountStatus,
} from "@clario/shared-contracts";

/**
 * F-13 wire serialisers (REST §4.1 Module B). Snake_case, matching the
 * F-09–F-12 responses. Only directory metadata is exposed — never password
 * hashes, MFA secrets, invitation/reset token digests or lockout internals
 * (FR-224).
 */

/** The `users` columns the F-13 serialiser reads. */
export interface InstitutionUserRow {
  id: string;
  institution_id: string | null;
  full_name: string;
  email: string;
  institutional_id_number: string | null;
  primary_department_id: string | null;
  account_status: string;
  is_under_18: boolean;
  guardian_name: string | null;
  guardian_email: string | null;
  guardian_consent_status: string;
  mfa_required: boolean;
  mfa_enrolled: boolean;
  last_login_at: Date | null;
  invitation_expires_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Wire shape of one institutional user (F-13 §D directory row). */
export interface InstitutionUserWire {
  id: UUID;
  institution_id: UUID;
  full_name: string;
  email: string;
  institutional_id_number: string;
  primary_department_id: UUID | null;
  primary_department_name: string | null;
  account_status: UserAccountStatus;
  roles: InstitutionalRoleCode[];
  mfa_required: boolean;
  mfa_enrolled: boolean;
  mfa_status: "ENROLLED" | "PENDING";
  is_under_18: boolean;
  guardian_name: string | null;
  guardian_email: string | null;
  guardian_consent_status: GuardianConsentStatus;
  last_login_at_utc: string | null;
  invitation_expires_at_utc: string | null;
  created_at_utc: string;
  updated_at_utc: string;
}

/** `GET /institution/users` wire shape (cursor = last row's user id). */
export interface InstitutionUserListWire {
  items: InstitutionUserWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

/** `POST /institution/users/{id}/recovery-assist` wire shape (FR-044). */
export interface RecoveryAssistWire {
  user_id: UUID;
  account_status: UserAccountStatus;
  action_taken:
    | "PASSWORD_RESET_EMAIL_QUEUED"
    | "LOCKOUT_CLEARED"
    | "INVITATION_RESENT";
  expires_at_utc: string | null;
}

export function serializeInstitutionUser(
  row: InstitutionUserRow,
  input: {
    roles: InstitutionalRoleCode[];
    primaryDepartmentName: string | null;
  },
): InstitutionUserWire {
  return {
    id: row.id as UUID,
    institution_id: row.institution_id as UUID,
    full_name: row.full_name,
    email: row.email,
    // Tenant users always carry one (chk_platform_vs_tenant_user).
    institutional_id_number: row.institutional_id_number ?? "",
    primary_department_id: row.primary_department_id as UUID | null,
    primary_department_name: input.primaryDepartmentName,
    account_status: row.account_status as UserAccountStatus,
    roles: input.roles,
    mfa_required: row.mfa_required,
    mfa_enrolled: row.mfa_enrolled,
    mfa_status: row.mfa_enrolled ? "ENROLLED" : "PENDING",
    is_under_18: row.is_under_18,
    guardian_name: row.guardian_name,
    guardian_email: row.guardian_email,
    guardian_consent_status:
      row.guardian_consent_status as GuardianConsentStatus,
    last_login_at_utc: row.last_login_at?.toISOString() ?? null,
    invitation_expires_at_utc:
      row.invitation_expires_at?.toISOString() ?? null,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}

/** One per-row bulk-import validation error (FR-038 preview report). */
export interface BulkImportRowErrorWire {
  row: number | null;
  field: string;
  code: string;
  message: string;
}

/**
 * `POST /institution/users/bulk-import` wire shape: the dry-run validation
 * preview and the atomic import result share one report. It never echoes
 * submitted cell values (formula-injection safe).
 */
export interface BulkImportReportWire {
  dry_run: boolean;
  valid: boolean;
  total_rows: number;
  valid_rows: number;
  error_rows: number;
  errors: BulkImportRowErrorWire[];
  capacity: {
    counted_users: number;
    limit: number;
    requested_users: number;
  };
  import_id: UUID | null;
  created_count: number;
  created_user_ids: UUID[];
}
