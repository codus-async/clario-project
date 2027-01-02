import type {
  AssessmentMonitoringDto,
  AssessmentReminderResultDto,
  ConsolidatedSheetDto,
} from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  AssessmentMonitoringQuery,
  AssessmentReminderBody,
} from "./schemas/assessment-monitoring.schemas.js";

/**
 * F-57/F-58 commands (Slice 6 Step 6). Tenant from the session,
 * coordinator scope from the appointment (BR-03) — no command
 * carries client-supplied scope.
 */

export interface AssessmentMonitoringCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
  query: AssessmentMonitoringQuery;
}
export type AssessmentMonitoringResult = AssessmentMonitoringDto;

export interface ConsolidatedSheetCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
  projectId: string;
}
export type ConsolidatedSheetResult = ConsolidatedSheetDto;

export interface ConsolidateProjectCommand extends ConsolidatedSheetCommand {}
export type ConsolidateProjectResult = ConsolidatedSheetDto;

export interface AssessmentReminderCommand extends ConsolidatedSheetCommand {
  body: AssessmentReminderBody;
}
export type AssessmentReminderResult = AssessmentReminderResultDto;
