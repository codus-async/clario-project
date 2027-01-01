import type { UUID } from "@clario/shared-contracts";

/**
 * F-05 wire serialisers (REST §3 Module A). Snake_case, matching the F-01
 * platform responses. Only directory metadata is exposed — never password
 * hashes, MFA secrets or invitation token digests (FR-224).
 */

/** The `users` columns the F-05 serialiser reads. */
export interface PlatformAdminRow {
  id: string;
  full_name: string;
  email: string;
  account_status: string;
  mfa_required: boolean;
  mfa_enrolled: boolean;
  last_login_at: Date | null;
  invitation_expires_at: Date | null;
  created_at: Date;
}

export type PlatformAdminAccountStatus = "INVITED" | "ACTIVE" | "DEACTIVATED";

/** Wire shape of one platform-admin row (F-05 §D). */
export interface PlatformAdminWire {
  id: UUID;
  full_name: string;
  email: string;
  account_status: PlatformAdminAccountStatus;
  mfa_required: boolean;
  mfa_enrolled: boolean;
  mfa_status: "ENROLLED" | "PENDING";
  last_login_at_utc: string | null;
  invitation_expires_at_utc: string | null;
  created_at_utc: string;
}

export interface PlatformAdminListWire {
  items: PlatformAdminWire[];
}

export function serializePlatformAdmin(
  row: PlatformAdminRow,
): PlatformAdminWire {
  return {
    id: row.id as UUID,
    full_name: row.full_name,
    email: row.email,
    account_status: row.account_status as PlatformAdminAccountStatus,
    mfa_required: row.mfa_required,
    mfa_enrolled: row.mfa_enrolled,
    mfa_status: row.mfa_enrolled ? "ENROLLED" : "PENDING",
    last_login_at_utc: row.last_login_at?.toISOString() ?? null,
    invitation_expires_at_utc:
      row.invitation_expires_at?.toISOString() ?? null,
    created_at_utc: row.created_at.toISOString(),
  };
}
