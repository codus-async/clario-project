import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  AssignSupervisorBody,
  ListCoordinatorSupervisorsQuery,
  ReassignSupervisorBody,
} from "./schemas/supervisor-assignment.schemas.js";
import type {
  AssignSupervisorResultWire,
  CoordinatorSupervisorSelectorListWire,
  SupervisorReassignmentWire,
} from "./supervisor-assignment.serializer.js";

/**
 * F-24 commands: coordinator commands like Steps 1–3 — tenant and
 * appointment from the session, scope re-loaded in-transaction
 * (BR-01/BR-03). No programme/session field a client could supply.
 */
interface CoordinatorCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

export interface ListCoordinatorSupervisorsCommand
  extends CoordinatorCommand {
  query: ListCoordinatorSupervisorsQuery;
}
export type ListCoordinatorSupervisorsResult =
  CoordinatorSupervisorSelectorListWire;

export interface AssignSupervisorCommand extends CoordinatorCommand {
  body: AssignSupervisorBody;
}
export type AssignSupervisorResult = AssignSupervisorResultWire;

/** F-27 reassignment command: project from the path, scope from session. */
export interface ReassignSupervisorCommand extends CoordinatorCommand {
  projectId: string;
  body: ReassignSupervisorBody;
}
export type ReassignSupervisorResult = SupervisorReassignmentWire;
