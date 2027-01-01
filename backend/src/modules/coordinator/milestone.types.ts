import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  CoordinatorMilestoneListWire,
  MilestoneMutationWire,
  ProgrammeGuidelinesWire,
  ProgrammeMilestoneWire,
} from "./milestone.serializer.js";
import type {
  CreateMilestoneBody,
  ReorderMilestonesBody,
  UpdateMilestoneBody,
  UpdateProgrammeGuidelinesBody,
} from "./schemas/milestones.schemas.js";

/**
 * F-29/F-30 commands: coordinator commands like Slice 4 — tenant and
 * appointment from the session, scope re-loaded in-transaction
 * (BR-01/BR-03). No programme/session field a client could supply.
 */
interface CoordinatorCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

export type ListMilestonesCommand = CoordinatorCommand;
export type ListMilestonesResult = CoordinatorMilestoneListWire;

export interface CreateMilestoneCommand extends CoordinatorCommand {
  body: CreateMilestoneBody;
}
export type CreateMilestoneResult = MilestoneMutationWire;

export interface UpdateMilestoneCommand extends CoordinatorCommand {
  milestoneId: string;
  body: UpdateMilestoneBody;
}
export type UpdateMilestoneResult = MilestoneMutationWire;

export interface DeleteMilestoneCommand extends CoordinatorCommand {
  milestoneId: string;
}
export type DeleteMilestoneResult = ProgrammeMilestoneWire;

export interface ReorderMilestonesCommand extends CoordinatorCommand {
  body: ReorderMilestonesBody;
}
export type ReorderMilestonesResult = CoordinatorMilestoneListWire;

export interface UpdateProgrammeGuidelinesCommand
  extends CoordinatorCommand {
  body: UpdateProgrammeGuidelinesBody;
}
export type UpdateProgrammeGuidelinesResult = ProgrammeGuidelinesWire;
