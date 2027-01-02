import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  AppointExaminersResultWire,
  ExaminationPanelWire,
  ExaminerAppointmentWire,
  ProjectExaminersWire,
} from "./examiner-appointment.serializer.js";
import type {
  AppointExaminersBody,
  AssignExaminerBody,
  CreateExaminationPanelBody,
  RemoveExaminerBody,
} from "./schemas/examiner-appointment.schemas.js";

/**
 * F-46–F-48 commands: coordinator commands like Slice 4 — tenant and
 * appointment from the session, scope re-loaded in-transaction
 * (BR-01/BR-03). No programme/session field a client could supply.
 */
interface CoordinatorCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

export interface CreateExaminationPanelCommand extends CoordinatorCommand {
  body: CreateExaminationPanelBody;
}
export type CreateExaminationPanelResult = ExaminationPanelWire;

export type ListExaminationPanelsCommand = CoordinatorCommand;
export interface ListExaminationPanelsResult {
  items: ExaminationPanelWire[];
}

export interface AppointExaminersCommand extends CoordinatorCommand {
  projectId: string;
  body: AppointExaminersBody;
}
export type AppointExaminersResult = AppointExaminersResultWire;

export interface AssignExaminerCommand extends CoordinatorCommand {
  body: AssignExaminerBody;
}
export type AssignExaminerResult = AppointExaminersResultWire;

export interface ListProjectExaminersCommand extends CoordinatorCommand {
  projectId: string;
}
export type ListProjectExaminersResult = ProjectExaminersWire;

export interface RemoveExaminerCommand extends CoordinatorCommand {
  projectId: string;
  examinerAppointmentId: string;
  body: RemoveExaminerBody;
}
export type RemoveExaminerResult = ExaminerAppointmentWire;
