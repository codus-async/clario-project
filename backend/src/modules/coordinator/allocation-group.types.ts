import type { RoleCode } from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type {
  ProjectAllocationWire,
  ProjectGroupListWire,
  ProjectGroupWire,
} from "./allocation-group.serializer.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  AddGroupMemberBody,
  AllocateIndividualBody,
  CreateGroupBody,
  ListGroupsQuery,
  RemoveGroupMemberBody,
  TransferGroupMemberBody,
  UpdateGroupSubmitterBody,
} from "./schemas/allocation-groups.schemas.js";

/**
 * F-21/F-22/F-23 commands. Coordinator commands carry the session's tenant
 * and appointment binding explicitly (never path/body scope, BR-01/BR-03);
 * the service re-loads the appointment in-transaction for the authoritative
 * (Programme, Session). The group-roster read is per-project (FR-076):
 * student member, assigned supervisor or coordinator of scope, resolved by
 * relationship via `loadProjectAccess` (SEC-11/SEC-12).
 */
interface CoordinatorCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

export interface AllocateIndividualCommand extends CoordinatorCommand {
  body: AllocateIndividualBody;
}
export type AllocateIndividualResult = ProjectAllocationWire;

export interface ListGroupsCommand extends CoordinatorCommand {
  query: ListGroupsQuery;
}
export type ListGroupsResult = ProjectGroupListWire;

export interface CreateGroupCommand extends CoordinatorCommand {
  body: CreateGroupBody;
}
export type CreateGroupResult = ProjectGroupWire;

export interface GetGroupCommand extends CoordinatorCommand {
  groupId: string;
}
export type GetGroupResult = ProjectGroupWire;

export interface UpdateGroupSubmitterCommand extends CoordinatorCommand {
  groupId: string;
  body: UpdateGroupSubmitterBody;
}
export type UpdateGroupSubmitterResult = ProjectGroupWire;

export interface AddGroupMemberCommand extends CoordinatorCommand {
  groupId: string;
  body: AddGroupMemberBody;
}
export type AddGroupMemberResult = ProjectGroupWire;

export interface RemoveGroupMemberCommand extends CoordinatorCommand {
  groupId: string;
  registrationId: string;
  body: RemoveGroupMemberBody;
}
export type RemoveGroupMemberResult = ProjectGroupWire;

export interface TransferGroupMemberCommand extends CoordinatorCommand {
  groupId: string;
  registrationId: string;
  body: TransferGroupMemberBody;
}
/** The source group after the transfer (target readable via GET). */
export type TransferGroupMemberResult = ProjectGroupWire;

/**
 * `GET /projects/{project_id}/group` (FR-076): any authenticated tenant
 * actor; access is resolved per project. `appointmentId` is set only for
 * coordinator callers (their session-bound appointment, BR-03).
 */
export interface GetProjectGroupCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor & { activeRole: RoleCode };
  appointmentId: string | null;
  projectId: string;
}
export type GetProjectGroupResult = ProjectGroupWire;
