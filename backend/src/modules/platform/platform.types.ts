import type { RoleCode } from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type {
  InstitutionDetailWire,
  InstitutionTenantListWire,
  InstitutionTenantWire,
} from "./institution.serializer.js";
import type {
  PlatformAdminListWire,
  PlatformAdminWire,
} from "./platform-admin.serializer.js";
import type {
  ChangeInstitutionStatusBody,
  CreateInstitutionBody,
  InitiateArchiveExportBody,
  ListInstitutionsQuery,
  UpdateInstitutionBody,
} from "./schemas/institution.schemas.js";
import type { InvitePlatformAdminBody } from "./schemas/platform-admin.schemas.js";

/** The authenticated actor a platform operation is attributed to. */
export interface PlatformActor {
  userId: string;
  activeRole: RoleCode;
  /** Source IP as seen by the API, or `null` when unavailable (audit column). */
  ip: string | null;
}

/**
 * `POST /platform/institutions` input. `tenantContext` is the platform-scope
 * context the PEP validated (`institutionId: null`, `isPlatformAdmin: true`);
 * the new tenant is bound inside the service's transaction (D3).
 */
export interface CreateInstitutionCommand {
  body: CreateInstitutionBody;
  actor: PlatformActor;
  tenantContext: TenantContext;
}

export type CreateInstitutionResult = InstitutionTenantWire;

/** `GET /platform/institutions` input/result (FR-005, D8). */
export interface ListInstitutionsCommand {
  query: ListInstitutionsQuery;
}

export type ListInstitutionsResult = InstitutionTenantListWire;

/** `GET /platform/institutions/{id}` input/result (FR-005, FR-023). */
export interface GetInstitutionCommand {
  institutionId: string;
  tenantContext: TenantContext;
}

export type GetInstitutionResult = InstitutionDetailWire;

/** `PATCH /platform/institutions/{id}` input/result (FR-001). */
export interface UpdateInstitutionCommand {
  institutionId: string;
  body: UpdateInstitutionBody;
  actor: PlatformActor;
  tenantContext: TenantContext;
}

export type UpdateInstitutionResult = InstitutionTenantWire;

/** `POST /platform/institutions/{id}/status` input/result (FR-003, D5). */
export interface ChangeInstitutionStatusCommand {
  institutionId: string;
  body: ChangeInstitutionStatusBody;
  actor: PlatformActor;
  tenantContext: TenantContext;
}

export type ChangeInstitutionStatusResult = InstitutionTenantWire;

/** `POST /platform/institutions/{id}/exports` input/result (FR-006, D7). */
export interface InitiateArchiveExportCommand {
  institutionId: string;
  body: InitiateArchiveExportBody;
  actor: PlatformActor;
  tenantContext: TenantContext;
}

export interface InitiateArchiveExportResult {
  export_request_id: string;
  requested_at_utc: string;
  expires_at_utc: string;
}

/** Env-driven first-admin bootstrap input (F-05 Step 1). */
export interface BootstrapPlatformAdminCommand {
  fullName: string;
  email: string;
}

export interface BootstrapPlatformAdminResult {
  status: "created" | "already_exists";
  admin: PlatformAdminWire | null;
}

/** `GET /platform/admins` result (F-05 §D). */
export type ListPlatformAdminsResult = PlatformAdminListWire;

/** `POST /platform/admins/invite` input (FR-018). */
export interface InvitePlatformAdminCommand {
  body: InvitePlatformAdminBody;
  actor: PlatformActor;
  tenantContext: TenantContext;
}

export type InvitePlatformAdminResult = PlatformAdminWire;

/** `POST /platform/admins/{user_id}/deactivate` input (FR-020/FR-021). */
export interface DeactivatePlatformAdminCommand {
  userId: string;
  actor: PlatformActor;
  tenantContext: TenantContext;
}

export type DeactivatePlatformAdminResult = PlatformAdminWire;
