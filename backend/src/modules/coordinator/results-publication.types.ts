import type {
  ApproveResultsResultDto,
  PublishResultsResultDto,
} from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  ApproveResultsBody,
  PublishResultsBody,
} from "./schemas/results-publication.schemas.js";

/**
 * F-59/F-60 commands (Slice 6 Step 7). Tenant from the session,
 * coordinator scope from the appointment (BR-03) — no command
 * carries client-supplied scope.
 */
export interface ApproveResultsCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
  body: ApproveResultsBody;
}
export type ApproveResultsResult = ApproveResultsResultDto;

export interface PublishResultsCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
  body: PublishResultsBody;
}
export type PublishResultsResult = PublishResultsResultDto;
