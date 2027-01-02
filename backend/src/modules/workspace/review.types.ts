import type {
  AllowedFileExtension,
  DiscussionEntryType,
  MilestoneType,
  ProjectMilestoneState,
  RoleCode,
  SubmissionReviewDecision,
} from "@clario/shared-contracts";

import type {
  ListDiscussionsQuery,
  PostDiscussionBody,
  ReviewSubmissionBody,
} from "./review.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-33/F-34 wire types (Slice 5 Step 4). Snake_case mirror of the
 * shared review/discussion DTOs. Discussion payloads are never served
 * to coordinators (FR-114) or IA/PA (BR-25), so no metadata-only
 * variant exists here — denial, not redaction.
 */

export interface DiscussionAttachmentWire {
  storage_object_id: string;
  download_path: string;
  sanitized_file_name: string | null;
  validated_extension: AllowedFileExtension;
  file_size_bytes: number;
}

export interface DiscussionEntryWire {
  id: string;
  project_id: string;
  submission_version_id: string;
  milestone_id: string;
  milestone_title: string;
  milestone_sequence_number: number;
  version_number: number;
  entry_type: DiscussionEntryType;
  author_user_id: string;
  author_full_name: string | null;
  author_role: RoleCode;
  comment_body: string;
  annotated_attachment: DiscussionAttachmentWire | null;
  created_at_utc: string;
}

export interface ReviewSubmissionResultWire {
  submission_version_id: string;
  project_id: string;
  milestone_id: string;
  milestone_title: string;
  milestone_sequence_number: number;
  milestone_type: MilestoneType;
  version_number: number;
  decision: SubmissionReviewDecision;
  progress_state: ProjectMilestoneState;
  reviewed_by_supervisor_id: string;
  reviewed_by_full_name: string | null;
  reviewed_at_utc: string;
  feedback_entry_id: string | null;
  annotated_attachment_object_id: string | null;
  next_milestone: {
    milestone_id: string;
    sequence_number: number;
    title: string;
    progress_state: ProjectMilestoneState;
  } | null;
  /** FR-107/decision 10: approved final version, derived. */
  is_examination_document: boolean;
  lifecycle_status: string;
}

export interface ReviewSubmissionCommand extends WorkspaceCommandBase {
  projectId: string;
  versionId: string;
  body: ReviewSubmissionBody;
  /** Optional annotated attachment temp file (Step 0 pipeline). */
  attachment?: {
    filePath: string;
    originalName: string;
    /** Mandatory when an attachment is present (DAT-05). */
    idempotencyToken: string;
  };
}

export interface ListDiscussionsCommand extends WorkspaceCommandBase {
  projectId: string;
  versionId: string;
  query: ListDiscussionsQuery;
}

export interface ListDiscussionsResult {
  project_id: string;
  submission_version_id: string;
  milestone_id: string;
  milestone_title: string;
  milestone_sequence_number: number;
  version_number: number;
  items: DiscussionEntryWire[];
  next_cursor: string | null;
}

export interface PostDiscussionCommand extends WorkspaceCommandBase {
  projectId: string;
  versionId: string;
  body: PostDiscussionBody;
  /** Supervisor formal-feedback attachment only (FR-111). */
  attachment?: {
    filePath: string;
    originalName: string;
    idempotencyToken: string;
  };
}
