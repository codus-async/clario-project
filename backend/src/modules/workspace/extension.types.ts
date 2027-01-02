import type { ExtensionRequestStatus } from "@clario/shared-contracts";

import type {
  CoordinatorDecisionBody,
  CreateExtensionBody,
  ListCoordinatorExtensionsQuery,
  ListExtensionsQuery,
  SupervisorRecommendationBody,
} from "./extension.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-42 wire types (Slice 5 Step 6). Snake_case mirror of the shared
 * DTOs; coordinator payloads null the reason and both comment fields
 * (decision 6 metadata-only) while keeping dates, status, names and
 * the evidence download path — evidence is the one coordinator
 * download exception, since the coordinator must judge it.
 */

export interface ExtensionRequestWire {
  id: string;
  project_id: string;
  milestone_id: string;
  milestone_title: string;
  milestone_sequence_number: number;
  status: ExtensionRequestStatus;
  original_effective_deadline_utc: string;
  requested_new_deadline_utc: string;
  student_reason: string | null;
  supporting_evidence_object_id: string | null;
  evidence_download_path: string | null;
  requested_by_user_id: string;
  requested_by_full_name: string | null;
  requested_at_utc: string;
  supervisor_user_id: string | null;
  supervisor_recommended_deadline_utc: string | null;
  supervisor_comments: string | null;
  supervisor_decided_at_utc: string | null;
  coordinator_user_id: string | null;
  approved_extended_deadline_utc: string | null;
  coordinator_comments: string | null;
  coordinator_decided_at_utc: string | null;
  current_effective_deadline_utc: string;
  institution_timezone: string;
  metadata_only: boolean;
  idempotent_replay: boolean;
}

export interface ListExtensionsResult {
  project_id: string;
  metadata_only: boolean;
  items: ExtensionRequestWire[];
  next_cursor: number | null;
}

export interface ListCoordinatorExtensionsResult {
  programme_id: string;
  academic_session_id: string;
  metadata_only: true;
  items: ExtensionRequestWire[];
  next_cursor: number | null;
}

export interface CreateExtensionCommand extends WorkspaceCommandBase {
  projectId: string;
  body: CreateExtensionBody;
  /** Optional supporting evidence (FR-140); file ⇒ Idempotency-Key. */
  evidence?: {
    filePath: string;
    originalName: string;
    idempotencyToken: string;
  };
}

export interface ListExtensionsCommand extends WorkspaceCommandBase {
  projectId: string;
  query: ListExtensionsQuery;
}

export interface GetExtensionCommand extends WorkspaceCommandBase {
  projectId: string;
  extensionId: string;
}

export interface SupervisorRecommendationCommand
  extends WorkspaceCommandBase {
  projectId: string;
  extensionId: string;
  body: SupervisorRecommendationBody;
}

export interface ListCoordinatorExtensionsCommand
  extends WorkspaceCommandBase {
  query: ListCoordinatorExtensionsQuery;
}

export interface CoordinatorDecisionCommand extends WorkspaceCommandBase {
  extensionId: string;
  body: CoordinatorDecisionBody;
}
