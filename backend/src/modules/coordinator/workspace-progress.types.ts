import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  CoordinatorProgressMonitoringQuery,
  ListSupervisorDashboardProjectsQuery,
} from "./schemas/workspace-progress.schemas.js";
import type {
  CoordinatorProgressMonitoringWire,
  ProjectWorkspaceWire,
  SupervisorDashboardWire,
} from "./workspace-progress.serializer.js";

/**
 * F-28/F-31/F-36/F-38 commands (Slice 5 Step 2). Tenant always from the
 * session; coordinator scope from the appointment, supervisor scope
 * from ACTIVE supervision history, student scope from registration /
 * active group membership — no command carries client-supplied scope.
 */

export interface GetProjectWorkspaceCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  /** Required when the actor is PROJECT_COORDINATOR (BR-03). */
  appointmentId: string | null;
  projectId: string;
}
export type GetProjectWorkspaceResult = ProjectWorkspaceWire;

export interface ListSupervisorDashboardProjectsCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  query: ListSupervisorDashboardProjectsQuery;
}
export type ListSupervisorDashboardProjectsResult = SupervisorDashboardWire;

export interface CoordinatorProgressMonitoringCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
  query: CoordinatorProgressMonitoringQuery;
}
export type CoordinatorProgressMonitoringResult =
  CoordinatorProgressMonitoringWire;
