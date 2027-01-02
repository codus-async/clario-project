import type {
  AllowedFileExtension,
  SharedDocumentStatus,
} from "@clario/shared-contracts";

import type {
  CreateSharedDocumentBody,
  ListSharedDocumentsQuery,
  PatchSharedDocumentBody,
  PromoteSharedDocumentBody,
  ReviseSharedDocumentBody,
} from "./shared-document.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-37 wire types (Slice 5 Step 5). Snake_case mirror of the shared
 * DTOs; coordinator payloads null title/filename/notes/download path
 * (decision 6) while keeping status, revision counts, timestamps and
 * uploader names for monitoring.
 */

export interface SharedDocumentRevisionWire {
  id: string;
  shared_document_id: string;
  revision_number: number;
  storage_object_id: string;
  download_path: string | null;
  sanitized_file_name: string | null;
  validated_extension: AllowedFileExtension;
  file_size_bytes: number;
  uploaded_by_user_id: string;
  uploaded_by_full_name: string | null;
  revision_notes: string | null;
  created_at: string;
}

export interface SharedDocumentWire {
  id: string;
  group_id: string;
  project_id: string;
  document_title: string | null;
  target_milestone_id: string | null;
  target_milestone_title: string | null;
  target_milestone_sequence_number: number | null;
  status: SharedDocumentStatus;
  current_revision_number: number;
  latest_revision: SharedDocumentRevisionWire;
  last_uploaded_by_user_id: string;
  last_uploaded_by_full_name: string | null;
  created_at: string;
  updated_at: string;
  idempotent_replay: boolean;
}

export interface SharedDocumentDetailWire extends SharedDocumentWire {
  metadata_only: boolean;
  revisions: SharedDocumentRevisionWire[];
}

export interface ListSharedDocumentsResult {
  group_id: string;
  project_id: string;
  group_code: string;
  metadata_only: boolean;
  items: SharedDocumentWire[];
  next_cursor: number | null;
}

export interface ListSharedDocumentsCommand extends WorkspaceCommandBase {
  groupId: string;
  query: ListSharedDocumentsQuery;
}

export interface GetSharedDocumentCommand extends WorkspaceCommandBase {
  groupId: string;
  documentId: string;
}

export interface CreateSharedDocumentCommand extends WorkspaceCommandBase {
  groupId: string;
  filePath: string;
  originalName: string;
  idempotencyToken: string;
  body: CreateSharedDocumentBody;
}

export interface ReviseSharedDocumentCommand extends WorkspaceCommandBase {
  groupId: string;
  documentId: string;
  filePath: string;
  originalName: string;
  idempotencyToken: string;
  body: ReviseSharedDocumentBody;
}

export interface PatchSharedDocumentCommand extends WorkspaceCommandBase {
  groupId: string;
  documentId: string;
  body: PatchSharedDocumentBody;
}

export interface ArchiveSharedDocumentCommand extends WorkspaceCommandBase {
  groupId: string;
  documentId: string;
}

export interface PromoteSharedDocumentCommand extends WorkspaceCommandBase {
  groupId: string;
  documentId: string;
  idempotencyToken: string;
  body: PromoteSharedDocumentBody;
}
