import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { InstitutionActor } from "./institution.types.js";
import type {
  BulkImportReportWire,
  InstitutionUserListWire,
  InstitutionUserWire,
  RecoveryAssistWire,
} from "./institution-user.serializer.js";
import type {
  CreateInstitutionUserBody,
  ListInstitutionUsersQuery,
  RecoveryAssistBody,
  ReplaceInstitutionUserRolesBody,
  UpdateInstitutionUserBody,
} from "./schemas/institution-users.schemas.js";

/**
 * F-13 commands. Every command carries the session's tenant explicitly:
 * `institutionId` comes from the authenticated session (never path/body,
 * BR-01) and `tenantContext` is the PEP-built context bound to the DB
 * transaction.
 */
interface TenantCommand {
  institutionId: string;
  tenantContext: TenantContext;
}

interface TenantMutation extends TenantCommand {
  actor: InstitutionActor;
}

export interface ListInstitutionUsersCommand extends TenantCommand {
  query: ListInstitutionUsersQuery;
}
export type ListInstitutionUsersResult = InstitutionUserListWire;

export interface CreateInstitutionUserCommand extends TenantMutation {
  body: CreateInstitutionUserBody;
}
export type CreateInstitutionUserResult = InstitutionUserWire;

export interface UpdateInstitutionUserCommand extends TenantMutation {
  userId: string;
  body: UpdateInstitutionUserBody;
}
export type UpdateInstitutionUserResult = InstitutionUserWire;

export interface ReplaceInstitutionUserRolesCommand extends TenantMutation {
  userId: string;
  body: ReplaceInstitutionUserRolesBody;
}
export type ReplaceInstitutionUserRolesResult = InstitutionUserWire;

export interface DeactivateInstitutionUserCommand extends TenantMutation {
  userId: string;
}
export type DeactivateInstitutionUserResult = InstitutionUserWire;

export interface RecoveryAssistCommand extends TenantMutation {
  userId: string;
  body: RecoveryAssistBody;
}
export type RecoveryAssistResult = RecoveryAssistWire;

export interface BulkImportInstitutionUsersCommand extends TenantMutation {
  /** Strict-UTF-8-decoded CSV text; byte/extension checks happen upstream. */
  csvText: string;
  dryRun: boolean;
}
export type BulkImportInstitutionUsersResult = BulkImportReportWire;
