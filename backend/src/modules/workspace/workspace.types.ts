import type {
  AllowedFileExtension,
  DocumentCategory,
  MalwareScanStatus,
  RoleCode,
} from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type { ValidatedUploadFile } from "../../infrastructure/storage/file-validation.js";

/**
 * Slice 5 workspace module types (F-28–F-44, F-76–F-80). Step 0 ships
 * the document storage pipeline + authorised download; Steps 1–8 add
 * milestones, workspace read models, submissions, review, shared docs,
 * extensions, penalties and reminders against these types.
 *
 * Tenant always comes from the session (BR-01); project access is by
 * relationship via `loadProjectAccess`, never role alone (SEC-11/12).
 */

export interface WorkspaceActor {
  userId: string;
  activeRole: RoleCode;
  ip: string | null;
}

export interface WorkspaceCommandBase {
  institutionId: string;
  tenantContext: TenantContext;
  actor: WorkspaceActor;
  /** Required when the actor is PROJECT_COORDINATOR (BR-03). */
  appointmentId: string | null;
}

/** Snake_case wire mirror of the shared storage-object DTO (F-76). */
export interface StorageObjectWire {
  id: string;
  institution_id: string;
  project_id: string;
  uploaded_by_user_id: string;
  document_category: DocumentCategory;
  sanitized_file_name: string;
  validated_extension: AllowedFileExtension;
  validated_mime_type: string;
  file_size_bytes: number;
  sha256_checksum: string;
  malware_scan_status: MalwareScanStatus;
  is_immutable_formal_version: boolean;
  created_at: string;
  /** True when an idempotent retry returned the original object. */
  idempotent_replay: boolean;
}

export interface StoreDocumentCommand extends WorkspaceCommandBase {
  projectId: string;
  documentCategory: DocumentCategory;
  /** Temp file streamed to disk by the upload middleware. */
  filePath: string;
  originalName: string;
  idempotencyToken: string;
  /** Per-milestone narrowing of the platform allow-list (Step 1/3). */
  permittedExtensions?: readonly AllowedFileExtension[];
  /** Formal submission versions only (BR-11); set by Step 3/5. */
  isImmutableFormalVersion?: boolean;
}

/**
 * A validated, scanned upload whose bytes are already in object
 * storage but whose `storage_objects` row is not yet recorded. Later
 * steps record it inside their business transaction (e.g. Step 3
 * version creation) so row + version commit atomically; orphaned
 * bytes without a row have no download path.
 */
export interface PreparedDocumentUpload {
  validated: ValidatedUploadFile;
  bucket: string;
  key: string;
  encryptionKeyRef: string;
}

export interface DownloadDocumentCommand extends WorkspaceCommandBase {
  storageObjectId: string;
}

export interface AuthorizedDocumentDownload {
  storageObject: StorageObjectWire;
  bucket: string;
  key: string;
}
