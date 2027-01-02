import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  DefenceScheduleListWire,
  DefenceScheduleWire,
} from "./defence-schedule.serializer.js";
import type {
  CreateDefenceScheduleBody,
  UpdateDefenceScheduleBody,
} from "./schemas/defence-schedule.schemas.js";

/**
 * F-49 commands: coordinator commands like Slice 4/6 — tenant and
 * appointment from the session, scope re-loaded in-transaction
 * (BR-01/BR-03). No programme/session field a client could supply.
 */
interface CoordinatorCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

export interface CreateDefenceScheduleCommand extends CoordinatorCommand {
  body: CreateDefenceScheduleBody;
}
export type CreateDefenceScheduleResult = DefenceScheduleWire;

export type ListDefenceSchedulesCommand = CoordinatorCommand;
export type ListDefenceSchedulesResult = DefenceScheduleListWire;

export interface GetDefenceScheduleCommand extends CoordinatorCommand {
  scheduleId: string;
}
export type GetDefenceScheduleResult = DefenceScheduleWire;

export interface UpdateDefenceScheduleCommand extends CoordinatorCommand {
  scheduleId: string;
  body: UpdateDefenceScheduleBody;
}
export type UpdateDefenceScheduleResult = DefenceScheduleWire;

export interface DeleteDefenceScheduleCommand extends CoordinatorCommand {
  scheduleId: string;
}
/** The cancelled schedule as it stood, for client confirmation. */
export type DeleteDefenceScheduleResult = DefenceScheduleWire;

export interface CompleteDefenceScheduleCommand extends CoordinatorCommand {
  scheduleId: string;
}
export type CompleteDefenceScheduleResult = DefenceScheduleWire;
