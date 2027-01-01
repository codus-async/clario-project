import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { InstitutionActor } from "./institution.types.js";
import type {
  CoordinatorAppointmentListWire,
  CoordinatorAppointmentWire,
  SupervisorRecordListWire,
  SupervisorRecordWire,
} from "./institution-assignment.serializer.js";
import type {
  CreateCoordinatorAppointmentBody,
  CreateSupervisorBody,
  ListCoordinatorAppointmentsQuery,
  ListSupervisorsQuery,
  RevokeCoordinatorAppointmentBody,
  UpdateSupervisorBody,
} from "./schemas/institution-assignments.schemas.js";

/**
 * F-15/F-16 commands. Tenant always from the session (BR-01), never
 * path/body; `tenantContext` is the PEP-built context bound to the DB
 * transaction.
 */
interface TenantCommand {
  institutionId: string;
  tenantContext: TenantContext;
}

interface TenantMutation extends TenantCommand {
  actor: InstitutionActor;
}

export interface ListCoordinatorAppointmentsCommand extends TenantCommand {
  query: ListCoordinatorAppointmentsQuery;
}
export type ListCoordinatorAppointmentsResult =
  CoordinatorAppointmentListWire;

export interface CreateCoordinatorAppointmentCommand extends TenantMutation {
  body: CreateCoordinatorAppointmentBody;
}
export type CreateCoordinatorAppointmentResult = CoordinatorAppointmentWire;

export interface RevokeCoordinatorAppointmentCommand extends TenantMutation {
  appointmentId: string;
  body: RevokeCoordinatorAppointmentBody;
}
export type RevokeCoordinatorAppointmentResult = CoordinatorAppointmentWire;

export interface ListSupervisorsCommand extends TenantCommand {
  query: ListSupervisorsQuery;
}
export type ListSupervisorsResult = SupervisorRecordListWire;

export interface CreateSupervisorCommand extends TenantMutation {
  body: CreateSupervisorBody;
}
export type CreateSupervisorResult = SupervisorRecordWire;

export interface UpdateSupervisorCommand extends TenantMutation {
  supervisorRecordId: string;
  body: UpdateSupervisorBody;
}
export type UpdateSupervisorResult = SupervisorRecordWire;
