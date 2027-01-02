import type {
  AllowedFileExtension,
  LatePenaltyOverrideStatus,
  MilestoneType,
  ProjectMilestoneState,
  ReviewDecision,
} from "@clario/shared-contracts";

import type {
  ListSubmissionVersionsQuery,
  SubmitSubmissionBody,
} from "./submission.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-32/F-35/F-43 wire types (Slice 5 Step 3). Snake_case mirror of the
 * shared formal-submission DTO; coordinator payloads null the content
 * fields (filename, notes, revision summary, download path) under
 * approved decision 6 while keeping states, versions, timestamps and
 * lateness visible for monitoring (FR-147).
 */

export interface SubmissionLatePenaltyWire {
  id: string;
  calculated_penalty_marks: string;
  overridden_penalty_marks: string | null;
  effective_penalty_marks: string;
  is_overridden: boolean;
  /** FR-152 vocabulary: ACTIVE / OVERRIDDEN / WAIVED. */
  override_status: LatePenaltyOverrideStatus;
}

export interface SubmissionVersionWire {
  id: string;
  project_id: string;
  milestone_id: string;
  milestone_title: string;
  milestone_sequence_number: number;
  milestone_type: MilestoneType;
  version_number: number;
  parent_version_id: string | null;
  storage_object_id: string;
  download_path: string | null;
  sanitized_file_name: string | null;
  validated_extension: AllowedFileExtension;
  file_size_bytes: number;
  submitted_by_user_id: string;
  submitted_by_full_name: string | null;
  submission_notes: string | null;
  revision_summary: string | null;
  server_receipt_utc: string;
  effective_deadline_utc: string;
  institution_timezone: string;
  deadline_display: string;
  is_late: boolean;
  late_duration_minutes: number;
  late_duration_days_ceil: number;
  review_decision: ReviewDecision;
  reviewed_by_supervisor_id: string | null;
  reviewed_at_utc: string | null;
  progress_state: ProjectMilestoneState;
  late_penalty: SubmissionLatePenaltyWire | null;
  idempotent_replay: boolean;
}

export interface SubmitSubmissionCommand extends WorkspaceCommandBase {
  projectId: string;
  milestoneId: string;
  /** Temp file streamed to disk by the Step 0 upload middleware. */
  filePath: string;
  originalName: string;
  /** Mandatory client idempotency token (DAT-05, decision 4). */
  idempotencyToken: string;
  body: SubmitSubmissionBody;
  /** F-37 promotion provenance (IDs only; audited, BR-11). */
  promotedFrom?: {
    sharedDocumentId: string;
    sharedDocumentRevisionId: string;
    sharedDocumentRevisionNumber: number;
  };
}

export interface ListSubmissionVersionsCommand extends WorkspaceCommandBase {
  projectId: string;
  milestoneId: string;
  query: ListSubmissionVersionsQuery;
}

export interface ListSubmissionVersionsResult {
  project_id: string;
  milestone_id: string;
  milestone_title: string;
  milestone_sequence_number: number;
  milestone_type: MilestoneType;
  progress_state: ProjectMilestoneState;
  effective_deadline_utc: string;
  institution_timezone: string;
  deadline_display: string;
  metadata_only: boolean;
  items: SubmissionVersionWire[];
  next_cursor: number | null;
}
