import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";

import {
  DocumentCategory,
  RoleCode,
  uploadIdempotencyTokenSchema,
  type AllowedFileExtension,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type appendAuditRecord,
} from "../../infrastructure/audit/audit-writer.js";
import type { withTenantTransaction } from "../../infrastructure/database/tenant-transaction.js";
import {
  validateUploadFile,
  type ValidatedUploadFile,
} from "../../infrastructure/storage/file-validation.js";
import {
  MalwareScannerUnavailableError,
  type MalwareScanner,
} from "../../infrastructure/storage/malware-scanner.js";
import {
  buildStorageObjectKey,
  StorageUnavailableError,
  type ObjectStorageAdapter,
} from "../../infrastructure/storage/storage.types.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import { loadCoordinatorScope } from "../coordinator/coordinator-scope.js";
import type {
  CoordinatorScope,
  ProjectAccess,
} from "../coordinator/coordinator.types.js";
import {
  assertFormalSubmitter,
  assertProjectRelationship,
  loadProjectAccess,
} from "../coordinator/project-access.js";
import type {
  AuthorizedDocumentDownload,
  DownloadDocumentCommand,
  PreparedDocumentUpload,
  StorageObjectWire,
  StoreDocumentCommand,
  WorkspaceActor,
} from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

export interface WorkspaceDependencies {
  runInTenantTransaction: typeof withTenantTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
  storage: ObjectStorageAdapter;
  malwareScanner: MalwareScanner;
}

interface StorageObjectRow {
  id: string;
  institution_id: string;
  project_id: string;
  uploaded_by_user_id: string;
  document_category: string;
  storage_bucket: string;
  storage_object_key: string;
  sanitized_file_name: string;
  validated_extension: string;
  validated_mime_type: string;
  file_size_bytes: bigint;
  sha256_checksum: string;
  malware_scan_status: string;
  is_immutable_formal_version: boolean;
  created_at: Date;
}

const STORAGE_OBJECT_SELECT = {
  id: true,
  institution_id: true,
  project_id: true,
  uploaded_by_user_id: true,
  document_category: true,
  storage_bucket: true,
  storage_object_key: true,
  sanitized_file_name: true,
  validated_extension: true,
  validated_mime_type: true,
  file_size_bytes: true,
  sha256_checksum: true,
  malware_scan_status: true,
  is_immutable_formal_version: true,
  created_at: true,
} as const;

function toWire(
  row: StorageObjectRow,
  idempotentReplay: boolean,
): StorageObjectWire {
  return {
    id: row.id,
    institution_id: row.institution_id,
    project_id: row.project_id,
    uploaded_by_user_id: row.uploaded_by_user_id,
    document_category: row.document_category as DocumentCategory,
    sanitized_file_name: row.sanitized_file_name,
    validated_extension: row.validated_extension as AllowedFileExtension,
    validated_mime_type: row.validated_mime_type,
    file_size_bytes: Number(row.file_size_bytes),
    sha256_checksum: row.sha256_checksum,
    malware_scan_status: row.malware_scan_status as StorageObjectWire["malware_scan_status"],
    is_immutable_formal_version: row.is_immutable_formal_version,
    created_at: row.created_at.toISOString(),
    idempotent_replay: idempotentReplay,
  };
}

function assertCommandTenant(command: {
  institutionId: string;
  tenantContext: {
    institutionId: string | null;
    isPlatformAdmin: boolean;
  };
}): void {
  if (
    command.tenantContext.isPlatformAdmin ||
    command.tenantContext.institutionId !== command.institutionId
  ) {
    throw new AppError(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "Workspace routes operate on the session's own tenant only (BR-01).",
    );
  }
}

/**
 * Upload authority by category, resolved from relationship (SEC-11/12):
 * formal submissions are designated-submitter-only (BR-08), shared docs
 * and extension evidence are open to active group members, feedback
 * attachments are the assigned supervisor's. Coordinators never upload
 * academic documents (BR-26 monitoring only).
 */
function assertUploadAuthority(
  access: ProjectAccess,
  category: DocumentCategory,
): void {
  switch (category) {
    case DocumentCategory.MILESTONE_SUBMISSION:
    case DocumentCategory.FINAL_PROJECT_SUBMISSION:
      assertFormalSubmitter(access);
      return;
    case DocumentCategory.SHARED_GROUP_WORKING_DOC:
    case DocumentCategory.EXTENSION_EVIDENCE:
      assertProjectRelationship(access, [
        "OWNER_STUDENT",
        "GROUP_MEMBER",
        "DESIGNATED_SUBMITTER",
      ]);
      return;
    case DocumentCategory.SUPERVISOR_FEEDBACK_ATTACHMENT:
      assertProjectRelationship(access, ["ASSIGNED_SUPERVISOR"]);
      return;
  }
}

/**
 * Document storage pipeline + authorised retrieval (F-76–F-78).
 *
 * Store: relationship authorization → extension/magic-byte/SHA-256
 * validation → malware scan (fail closed) → bytes to the storage
 * adapter under an opaque key → `storage_objects` row written
 * `PENDING_SCAN` explicitly and promoted to `CLEAN` only on the scan
 * verdict already obtained, audited in-transaction (IDs/status only,
 * never the filename). Idempotency-token retries return the original
 * object (DAT-05); the same token with different content/project is a
 * conflict, never a silent alias.
 *
 * Download (F-77): relationship-authorized per project on every
 * request, coordinator metadata-only except extension evidence
 * (decision 6), IA/PA blocked by PEP + no relationship, former
 * supervisor revoked via ACTIVE history, `PENDING_SCAN`/
 * `REJECTED_INFECTED` never downloadable, denied attempts audited
 * (FR-268) and granted downloads audited `DOCUMENT_DOWNLOADED`/
 * `SUCCESS` in a transaction that commits before the denial is
 * thrown / bytes are streamed. An appointed examiner (SEC-13,
 * F-50) may retrieve ONLY the approved final version — the FR-107
 * examination document: intermediate milestone drafts, earlier
 * (unapproved) final versions and supervisor feedback attachments
 * are denied (AC-F77-03, BR-17); a removed examiner has no ACTIVE
 * appointment and is denied immediately (AC-F50-03).
 */
export class DocumentService {
  private readonly deps: WorkspaceDependencies;

  constructor(options: { dependencies: WorkspaceDependencies }) {
    this.deps = options.dependencies;
  }

  private async resolveAccess(
    tx: Tx,
    command: {
      institutionId: string;
      actor: WorkspaceActor;
      appointmentId: string | null;
    },
    projectId: string,
    options: { includeExaminer?: boolean } = {},
  ): Promise<ProjectAccess> {
    let coordinatorScope: CoordinatorScope | undefined;
    if (command.actor.activeRole === RoleCode.PROJECT_COORDINATOR) {
      if (command.appointmentId === null) {
        throw new AppError(
          ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
          "Coordinator document access requires a bound appointment (BR-03).",
        );
      }
      coordinatorScope = await loadCoordinatorScope(tx, {
        institutionId: command.institutionId,
        appointmentId: command.appointmentId,
        coordinatorUserId: command.actor.userId,
      });
    }
    return loadProjectAccess(tx, {
      institutionId: command.institutionId,
      projectId,
      userId: command.actor.userId,
      activeRole: command.actor.activeRole,
      ...(coordinatorScope !== undefined ? { coordinatorScope } : {}),
      ...(options.includeExaminer === true ? { includeExaminer: true } : {}),
    });
  }

  /**
   * Validates, scans and stores the bytes; no DB row yet. Callers that
   * need row+business-record atomicity (Step 3 submissions) use this
   * plus {@link recordPreparedDocument} inside their transaction.
   */
  async prepareDocumentUpload(input: {
    institutionId: string;
    projectId: string;
    filePath: string;
    originalName: string;
    permittedExtensions?: readonly AllowedFileExtension[];
  }): Promise<PreparedDocumentUpload> {
    const validated: ValidatedUploadFile = await validateUploadFile({
      filePath: input.filePath,
      originalName: input.originalName,
      ...(input.permittedExtensions !== undefined
        ? { permittedExtensions: input.permittedExtensions }
        : {}),
    });

    let scan;
    try {
      scan = await this.deps.malwareScanner.scanFile(input.filePath);
    } catch (error) {
      if (error instanceof MalwareScannerUnavailableError) {
        throw new AppError(ERROR_CODES.SERVICE_UNAVAILABLE, error.message);
      }
      throw error;
    }
    if (scan.status === "REJECTED_INFECTED") {
      throw new AppError(
        ERROR_CODES.MALICIOUS_FILE_DETECTED,
        "The uploaded file was rejected by malware scanning and was not stored.",
        [{ field: "file", message: "Malicious file detected." }],
      );
    }

    const key = buildStorageObjectKey({
      institutionId: input.institutionId,
      projectId: input.projectId,
      objectId: randomUUID(),
    });
    try {
      await this.deps.storage.put({
        key,
        body: createReadStream(input.filePath),
        contentLength: validated.fileSizeBytes,
        contentType: validated.validatedMimeType,
        sha256Checksum: validated.sha256Checksum,
      });
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        throw new AppError(ERROR_CODES.SERVICE_UNAVAILABLE, error.message);
      }
      throw error;
    }
    return {
      validated,
      bucket: this.deps.storage.bucket,
      key,
      encryptionKeyRef: this.deps.storage.encryptionKeyRef,
    };
  }

  /** Deletes prepared bytes that will not be recorded (orphan cleanup). */
  async discardPreparedDocument(
    prepared: PreparedDocumentUpload,
  ): Promise<void> {
    await this.deps.storage.delete(prepared.key).catch(() => undefined);
  }

  /**
   * Records a prepared upload inside the caller's tenant transaction:
   * idempotency check, `PENDING_SCAN` insert promoted to `CLEAN` on
   * the already-obtained scan verdict, in-transaction audit. Returns
   * the original object on an idempotent replay (caller discards the
   * duplicate prepared bytes).
   */
  async recordPreparedDocument(
    tx: Tx,
    input: {
      institutionId: string;
      actor: WorkspaceActor;
      access: ProjectAccess;
      documentCategory: DocumentCategory;
      idempotencyToken: string;
      isImmutableFormalVersion?: boolean;
      prepared: PreparedDocumentUpload;
    },
  ): Promise<StorageObjectWire> {
    const token = uploadIdempotencyTokenSchema.parse(input.idempotencyToken);
    const existing = await tx.storage_objects.findFirst({
      where: {
        institution_id: input.institutionId,
        upload_idempotency_token: token,
      },
      select: STORAGE_OBJECT_SELECT,
    });
    if (existing !== null) {
      if (
        existing.project_id !== input.access.project.id ||
        existing.uploaded_by_user_id !== input.actor.userId ||
        existing.document_category !== input.documentCategory ||
        existing.sha256_checksum !== input.prepared.validated.sha256Checksum
      ) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          "This idempotency token was already used for a different upload.",
          [
            {
              field: "idempotency_token",
              message: "Token already used for a different upload.",
            },
          ],
        );
      }
      return toWire(existing, true);
    }

    const created = await tx.storage_objects.create({
      data: {
        institution_id: input.institutionId,
        project_id: input.access.project.id,
        uploaded_by_user_id: input.actor.userId,
        document_category: input.documentCategory,
        storage_bucket: input.prepared.bucket,
        storage_object_key: input.prepared.key,
        sanitized_file_name: input.prepared.validated.sanitizedFileName,
        validated_extension: input.prepared.validated.validatedExtension,
        validated_mime_type: input.prepared.validated.validatedMimeType,
        file_size_bytes: BigInt(input.prepared.validated.fileSizeBytes),
        sha256_checksum: input.prepared.validated.sha256Checksum,
        // Explicit PENDING_SCAN: the column defaults to CLEAN, and no
        // code path may write CLEAN without a scan verdict (FR-263).
        malware_scan_status: "PENDING_SCAN",
        encryption_key_ref: input.prepared.encryptionKeyRef,
        upload_idempotency_token: token,
        is_immutable_formal_version: input.isImmutableFormalVersion ?? false,
      },
      select: STORAGE_OBJECT_SELECT,
    });
    const promoted = await tx.storage_objects.update({
      where: { id: created.id },
      data: { malware_scan_status: "CLEAN" },
      select: STORAGE_OBJECT_SELECT,
    });

    await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
      institutionId: input.institutionId,
      programmeId: input.access.project.programmeId,
      academicSessionId: input.access.project.academicSessionId,
      projectId: input.access.project.id,
      actor: input.actor,
      actionCode: AUDIT_ACTIONS.DOCUMENT_STORED,
      targetEntityType: "storage_object",
      targetEntityId: promoted.id,
      resultingState: {
        document_category: promoted.document_category,
        malware_scan_status: promoted.malware_scan_status,
        file_size_bytes: Number(promoted.file_size_bytes),
        validated_extension: promoted.validated_extension,
        is_immutable_formal_version: promoted.is_immutable_formal_version,
      },
      isConfidentialAcademicPayload: true,
    });
    return toWire(promoted, false);
  }

  /** Full pipeline convenience used until Step 3/5 business endpoints. */
  async storeDocument(
    command: StoreDocumentCommand,
  ): Promise<StorageObjectWire> {
    assertCommandTenant(command);
    uploadIdempotencyTokenSchema.parse(command.idempotencyToken);

    // Authorize before any bytes are read or stored.
    await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const access = await this.resolveAccess(tx, command, command.projectId);
        assertUploadAuthority(access, command.documentCategory);
      },
    );

    const prepared = await this.prepareDocumentUpload({
      institutionId: command.institutionId,
      projectId: command.projectId,
      filePath: command.filePath,
      originalName: command.originalName,
      ...(command.permittedExtensions !== undefined
        ? { permittedExtensions: command.permittedExtensions }
        : {}),
    });

    try {
      const stored = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          // Re-resolve inside the recording transaction: access revoked
          // between prepare and record must not land a document.
          const access = await this.resolveAccess(
            tx,
            command,
            command.projectId,
          );
          assertUploadAuthority(access, command.documentCategory);
          return this.recordPreparedDocument(tx, {
            institutionId: command.institutionId,
            actor: command.actor,
            access,
            documentCategory: command.documentCategory,
            idempotencyToken: command.idempotencyToken,
            ...(command.isImmutableFormalVersion !== undefined
              ? { isImmutableFormalVersion: command.isImmutableFormalVersion }
              : {}),
            prepared,
          });
        },
      );
      if (stored.idempotent_replay) {
        await this.discardPreparedDocument(prepared);
      }
      return stored;
    } catch (error) {
      await this.discardPreparedDocument(prepared);
      throw error;
    }
  }

  /**
   * Authorises one download (F-77) and audits the outcome. The audit
   * transaction commits before a denial is thrown, so FR-268 denied
   * attempts are recorded even though the request fails.
   */
  async authorizeDownload(
    command: DownloadDocumentCommand,
  ): Promise<AuthorizedDocumentDownload> {
    assertCommandTenant(command);

    type Outcome =
      | { kind: "allowed"; download: AuthorizedDocumentDownload }
      | { kind: "denied"; error: AppError };

    const outcome: Outcome = await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx): Promise<Outcome> => {
        const row = await tx.storage_objects.findFirst({
          where: {
            id: command.storageObjectId,
            institution_id: command.institutionId,
          },
          select: STORAGE_OBJECT_SELECT,
        });
        if (row === null) {
          // Cross-tenant ids are invisible under RLS: indistinguishable
          // 404, and no audit row can be scoped to a foreign project.
          return {
            kind: "denied",
            error: new AppError(
              ERROR_CODES.RESOURCE_NOT_FOUND,
              "Document not found.",
            ),
          };
        }

        let access: ProjectAccess;
        try {
          access = await this.resolveAccess(tx, command, row.project_id, {
            includeExaminer: true,
          });
        } catch (error) {
          await this.auditDownload(tx, command, row, null, "DENIED");
          return {
            kind: "denied",
            error:
              error instanceof AppError
                ? error
                : new AppError(
                    ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
                    "This document is outside your assignment scope (SEC-11, SEC-12).",
                  ),
          };
        }

        const coordinatorContentDenied =
          access.relationship === "COORDINATOR_OF_SCOPE" &&
          row.document_category !== DocumentCategory.EXTENSION_EVIDENCE;
        if (coordinatorContentDenied) {
          await this.auditDownload(tx, command, row, access, "DENIED");
          return {
            kind: "denied",
            error: new AppError(
              ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
              "Coordinators monitor project metadata only and cannot download academic documents (BR-26).",
            ),
          };
        }

        if (access.relationship === "ASSIGNED_EXAMINER") {
          const isExaminationDocument =
            await this.isApprovedFinalVersionObject(tx, command, row, access);
          if (!isExaminationDocument) {
            await this.auditDownload(tx, command, row, access, "DENIED");
            return {
              kind: "denied",
              error: new AppError(
                ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
                "Examiners may retrieve only the approved final examination document for an assigned project (SEC-13, BR-17).",
              ),
            };
          }
        }

        if (row.malware_scan_status !== "CLEAN") {
          await this.auditDownload(tx, command, row, access, "DENIED");
          return {
            kind: "denied",
            error: new AppError(
              ERROR_CODES.DOCUMENT_NOT_AVAILABLE,
              "This document has not passed malware scanning and cannot be downloaded.",
            ),
          };
        }

        await this.auditDownload(tx, command, row, access, "SUCCESS");
        return {
          kind: "allowed",
          download: {
            storageObject: toWire(row, false),
            bucket: row.storage_bucket,
            key: row.storage_object_key,
          },
        };
      },
    );

    if (outcome.kind === "denied") {
      throw outcome.error;
    }
    return outcome.download;
  }

  /**
   * FR-107/AC-F77-03: the object is the storage object of the
   * approved version of the project's FINAL_SUBMISSION milestone
   * state — not merely any FINAL_PROJECT_SUBMISSION-category upload
   * (earlier unapproved final versions stay examiner-invisible).
   */
  private async isApprovedFinalVersionObject(
    tx: Tx,
    command: DownloadDocumentCommand,
    row: StorageObjectRow,
    access: ProjectAccess,
  ): Promise<boolean> {
    if (row.document_category !== DocumentCategory.FINAL_PROJECT_SUBMISSION) {
      return false;
    }
    const finalMilestone = await tx.programme_milestones.findFirst({
      where: {
        institution_id: command.institutionId,
        programme_id: access.project.programmeId,
        academic_session_id: access.project.academicSessionId,
        milestone_type: "FINAL_SUBMISSION",
      },
      select: { id: true },
    });
    if (finalMilestone === null) return false;
    const state = await tx.project_milestone_states.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: row.project_id,
        milestone_id: finalMilestone.id,
      },
      select: { approved_version_id: true },
    });
    if (state?.approved_version_id == null) return false;
    const version = await tx.submission_versions.findFirst({
      where: {
        id: state.approved_version_id,
        institution_id: command.institutionId,
        project_id: row.project_id,
        milestone_id: finalMilestone.id,
        review_decision: "APPROVED",
      },
      select: { storage_object_id: true },
    });
    return version?.storage_object_id === row.id;
  }

  private async auditDownload(
    tx: Tx,
    command: DownloadDocumentCommand,
    row: StorageObjectRow,
    access: ProjectAccess | null,
    outcome: "SUCCESS" | "DENIED",
  ): Promise<void> {
    // Scope columns come from the project when access resolved; when it
    // did not, load the project's scope directly for the audit row.
    let programmeId = access?.project.programmeId;
    let academicSessionId = access?.project.academicSessionId;
    if (programmeId === undefined || academicSessionId === undefined) {
      const project = await tx.projects.findFirst({
        where: { id: row.project_id, institution_id: command.institutionId },
        select: { programme_id: true, academic_session_id: true },
      });
      programmeId = project?.programme_id;
      academicSessionId = project?.academic_session_id;
    }
    if (programmeId === undefined || academicSessionId === undefined) {
      return;
    }
    await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
      institutionId: command.institutionId,
      programmeId,
      academicSessionId,
      projectId: row.project_id,
      actor: command.actor,
      actionCode:
        outcome === "SUCCESS"
          ? AUDIT_ACTIONS.DOCUMENT_DOWNLOADED
          : AUDIT_ACTIONS.DOCUMENT_DOWNLOAD_DENIED,
      targetEntityType: "storage_object",
      targetEntityId: row.id,
      resultingState: {
        document_category: row.document_category,
        malware_scan_status: row.malware_scan_status,
        outcome,
      },
      isConfidentialAcademicPayload: true,
      outcome,
    });
  }

  /** Streams authorised bytes; caller sets download headers (F-77). */
  async openDownloadStream(key: string) {
    try {
      return await this.deps.storage.get(key);
    } catch (error) {
      if (error instanceof StorageUnavailableError) {
        throw new AppError(ERROR_CODES.SERVICE_UNAVAILABLE, error.message);
      }
      throw error;
    }
  }
}
