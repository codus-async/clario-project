import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import {
  AcademicSessionStatus,
  DocumentCategory,
  RoleCode,
  uploadIdempotencyTokenSchema,
  type AllowedFileExtension,
  type SharedDocumentStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { SHARED_DOCUMENT_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import { loadCoordinatorScope } from "../coordinator/coordinator-scope.js";
import type {
  CoordinatorScope,
  ProjectAccess,
} from "../coordinator/coordinator.types.js";
import {
  assertFormalSubmitter,
  assertProjectRelationship,
  assertProjectWritable,
  loadProjectAccess,
} from "../coordinator/project-access.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import type {
  DocumentService,
  WorkspaceDependencies,
} from "./document.service.js";
import type { SubmissionService } from "./submission.service.js";
import type { SubmissionVersionWire } from "./submission.types.js";
import type {
  ArchiveSharedDocumentCommand,
  CreateSharedDocumentCommand,
  GetSharedDocumentCommand,
  ListSharedDocumentsCommand,
  ListSharedDocumentsResult,
  PatchSharedDocumentCommand,
  PromoteSharedDocumentCommand,
  ReviseSharedDocumentCommand,
  SharedDocumentDetailWire,
  SharedDocumentRevisionWire,
  SharedDocumentWire,
} from "./shared-document.types.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Shared group documents (F-37, FR-122–FR-126), Slice 5 Step 5.
 *
 * Any active group member uploads/revises/archives (explicitly not
 * submitter-gated, AC-F37-01); the assigned supervisor reads and
 * downloads; the coordinator lists metadata-only (decision 6: title,
 * filename, notes, download path null) and never downloads; IA/PA are
 * denied by PEP classification and again by relationship; former
 * supervisors lose access via ACTIVE history; cross-group ids deny.
 * Uploads run the Step 0 pipeline (50 MB, formats, magic bytes, scan,
 * AC-F37-03) as SHARED_GROUP_WORKING_DOC, not immutable-formal;
 * revisions preserve history with uploader + timestamp (FR-125);
 * archive hides from the active list while revisions stay
 * member-downloadable, no hard delete (decision 13). Writes are
 * ACTIVE-session only (decision 20); reads stay open in CLOSED.
 * Promotion (FR-126) is designated-submitter-only (BR-08): the chosen
 * revision's bytes are copied through the Step 3 submission flow into
 * a new immutable formal object — never aliased, so the formal
 * version survives shared-document archiving (BR-11) — with provenance
 * IDs in the submission audit. Audit/outbox carry IDs/status only.
 */

interface GroupContext {
  group: { id: string; project_id: string; group_code: string };
  access: ProjectAccess;
  metadataOnly: boolean;
}

interface DocumentRow {
  id: string;
  group_id: string;
  project_id: string;
  document_title: string;
  target_milestone_id: string | null;
  current_revision_number: number;
  latest_storage_object_id: string;
  last_uploaded_by_user_id: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

interface RevisionRow {
  id: string;
  shared_document_id: string;
  revision_number: number;
  storage_object_id: string;
  uploaded_by_user_id: string;
  revision_notes: string | null;
  created_at: Date;
}

const DOCUMENT_SELECT = {
  id: true,
  group_id: true,
  project_id: true,
  document_title: true,
  target_milestone_id: true,
  current_revision_number: true,
  latest_storage_object_id: true,
  last_uploaded_by_user_id: true,
  status: true,
  created_at: true,
  updated_at: true,
} as const;

const REVISION_SELECT = {
  id: true,
  shared_document_id: true,
  revision_number: true,
  storage_object_id: true,
  uploaded_by_user_id: true,
  revision_notes: true,
  created_at: true,
} as const;

function assertCommandTenant(command: WorkspaceCommandBase): void {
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

export class SharedDocumentService {
  private readonly deps: WorkspaceDependencies;
  private readonly documentService: DocumentService;
  private readonly submissionService: SubmissionService;

  constructor(options: {
    dependencies: WorkspaceDependencies;
    documentService: DocumentService;
    submissionService: SubmissionService;
  }) {
    this.deps = options.dependencies;
    this.documentService = options.documentService;
    this.submissionService = options.submissionService;
  }

  private async resolveGroup(
    tx: Tx,
    command: WorkspaceCommandBase,
    groupId: string,
  ): Promise<GroupContext> {
    const group = await tx.project_groups.findFirst({
      where: { id: groupId, institution_id: command.institutionId },
      select: { id: true, project_id: true, group_code: true },
    });
    if (group === null) {
      // Cross-tenant ids are invisible under RLS: indistinguishable 404.
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Group not found.");
    }
    let coordinatorScope: CoordinatorScope | undefined;
    if (command.actor.activeRole === RoleCode.PROJECT_COORDINATOR) {
      if (command.appointmentId === null) {
        throw new AppError(
          ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
          "Coordinator group access requires a bound appointment (BR-03).",
        );
      }
      coordinatorScope = await loadCoordinatorScope(tx, {
        institutionId: command.institutionId,
        appointmentId: command.appointmentId,
        coordinatorUserId: command.actor.userId,
      });
    }
    const access = await loadProjectAccess(tx, {
      institutionId: command.institutionId,
      projectId: group.project_id,
      userId: command.actor.userId,
      activeRole: command.actor.activeRole,
      ...(coordinatorScope !== undefined ? { coordinatorScope } : {}),
    });
    if (
      (access.relationship === "GROUP_MEMBER" ||
        access.relationship === "DESIGNATED_SUBMITTER") &&
      access.groupId !== group.id
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "This group is outside your assignment scope (SEC-11).",
      );
    }
    return {
      group,
      access,
      metadataOnly: access.relationship === "COORDINATOR_OF_SCOPE",
    };
  }

  private assertMember(context: GroupContext): void {
    assertProjectRelationship(context.access, [
      "GROUP_MEMBER",
      "DESIGNATED_SUBMITTER",
    ]);
  }

  private assertWritable(context: GroupContext): void {
    assertProjectWritable(context.access);
    if (
      context.access.project.academicSessionStatus !==
      AcademicSessionStatus.ACTIVE
    ) {
      throw new AppError(
        ERROR_CODES.MILESTONE_LOCKED,
        "Shared documents are writable only while the academic session is ACTIVE (decision 20).",
      );
    }
  }

  private async loadDocument(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: GroupContext,
    documentId: string,
  ): Promise<DocumentRow> {
    const row = await tx.shared_group_documents.findFirst({
      where: {
        id: documentId,
        institution_id: command.institutionId,
        group_id: context.group.id,
        project_id: context.group.project_id,
      },
      select: DOCUMENT_SELECT,
    });
    if (row === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Shared document not found.",
      );
    }
    return row;
  }

  private async assertTargetMilestone(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: GroupContext,
    milestoneId: string | null | undefined,
  ): Promise<void> {
    if (milestoneId === undefined || milestoneId === null) return;
    const milestone = await tx.programme_milestones.findFirst({
      where: {
        id: milestoneId,
        institution_id: command.institutionId,
        programme_id: context.access.project.programmeId,
        academic_session_id: context.access.project.academicSessionId,
      },
      select: { id: true },
    });
    if (milestone === null) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "The target milestone is not part of this group's programme and session.",
        [
          {
            field: "target_milestone_id",
            message: "Unknown milestone for this group.",
          },
        ],
      );
    }
  }

  private async serializeRevision(
    tx: Tx,
    command: WorkspaceCommandBase,
    row: RevisionRow,
    metadataOnly: boolean,
  ): Promise<SharedDocumentRevisionWire> {
    const [storageObject, uploader] = await Promise.all([
      tx.storage_objects.findFirst({
        where: {
          id: row.storage_object_id,
          institution_id: command.institutionId,
        },
        select: {
          sanitized_file_name: true,
          validated_extension: true,
          file_size_bytes: true,
        },
      }),
      tx.users.findFirst({
        where: {
          id: row.uploaded_by_user_id,
          institution_id: command.institutionId,
        },
        select: { full_name: true },
      }),
    ]);
    return {
      id: row.id,
      shared_document_id: row.shared_document_id,
      revision_number: row.revision_number,
      storage_object_id: row.storage_object_id,
      download_path: metadataOnly
        ? null
        : `/api/v1/documents/${row.storage_object_id}/download`,
      sanitized_file_name: metadataOnly
        ? null
        : (storageObject?.sanitized_file_name ?? null),
      validated_extension: (storageObject?.validated_extension ??
        "pdf") as AllowedFileExtension,
      file_size_bytes: Number(storageObject?.file_size_bytes ?? 0n),
      uploaded_by_user_id: row.uploaded_by_user_id,
      uploaded_by_full_name: uploader?.full_name ?? null,
      revision_notes: metadataOnly ? null : row.revision_notes,
      created_at: row.created_at.toISOString(),
    };
  }

  private async serializeDocument(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: GroupContext,
    row: DocumentRow,
    idempotentReplay: boolean,
  ): Promise<SharedDocumentWire> {
    const [latest, milestone, uploader] = await Promise.all([
      tx.shared_group_document_revisions.findFirst({
        where: {
          institution_id: command.institutionId,
          shared_document_id: row.id,
          revision_number: row.current_revision_number,
        },
        select: REVISION_SELECT,
      }),
      row.target_milestone_id === null
        ? Promise.resolve(null)
        : tx.programme_milestones.findFirst({
            where: {
              id: row.target_milestone_id,
              institution_id: command.institutionId,
            },
            select: { title: true, sequence_number: true },
          }),
      tx.users.findFirst({
        where: {
          id: row.last_uploaded_by_user_id,
          institution_id: command.institutionId,
        },
        select: { full_name: true },
      }),
    ]);
    if (latest === null) {
      throw new AppError(
        ERROR_CODES.DOCUMENT_NOT_AVAILABLE,
        "This shared document has no recorded revision.",
      );
    }
    return {
      id: row.id,
      group_id: row.group_id,
      project_id: row.project_id,
      document_title: context.metadataOnly ? null : row.document_title,
      target_milestone_id: row.target_milestone_id,
      target_milestone_title: milestone?.title ?? null,
      target_milestone_sequence_number: milestone?.sequence_number ?? null,
      status: row.status as SharedDocumentStatus,
      current_revision_number: row.current_revision_number,
      latest_revision: await this.serializeRevision(
        tx,
        command,
        latest,
        context.metadataOnly,
      ),
      last_uploaded_by_user_id: row.last_uploaded_by_user_id,
      last_uploaded_by_full_name: uploader?.full_name ?? null,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
      idempotent_replay: idempotentReplay,
    };
  }

  private async audit(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: GroupContext,
    input: {
      actionCode:
        | typeof AUDIT_ACTIONS.SHARED_DOCUMENT_CREATED
        | typeof AUDIT_ACTIONS.SHARED_DOCUMENT_REVISED
        | typeof AUDIT_ACTIONS.SHARED_DOCUMENT_ARCHIVED;
      documentId: string;
      previousState?: Record<string, string | number | boolean | null>;
      resultingState: Record<string, string | number | boolean | null>;
    },
  ): Promise<void> {
    await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
      institutionId: command.institutionId,
      programmeId: context.access.project.programmeId,
      academicSessionId: context.access.project.academicSessionId,
      projectId: context.group.project_id,
      actor: command.actor,
      actionCode: input.actionCode,
      targetEntityType: "shared_group_document",
      targetEntityId: input.documentId,
      ...(input.previousState !== undefined
        ? { previousState: input.previousState }
        : {}),
      resultingState: input.resultingState,
      isConfidentialAcademicPayload: true,
    });
  }

  /** Notify the other active members (summary + deep link only). */
  private async notifyMembers(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: GroupContext,
    input: {
      documentId: string;
      action: "CREATED" | "REVISED";
      revisionNumber: number;
    },
  ): Promise<void> {
    const members = await tx.project_group_members.findMany({
      where: {
        institution_id: command.institutionId,
        group_id: context.group.id,
        member_status: "ACTIVE",
        student_user_id: { not: command.actor.userId },
      },
      select: { student_user_id: true },
    });
    if (members.length === 0) return;
    const [institution, programme, session] = await Promise.all([
      tx.institutions.findFirst({
        where: { id: command.institutionId },
        select: { name: true },
      }),
      tx.programmes.findFirst({
        where: {
          id: context.access.project.programmeId,
          institution_id: command.institutionId,
        },
        select: { name: true, code: true },
      }),
      tx.academic_sessions.findFirst({
        where: {
          id: context.access.project.academicSessionId,
          institution_id: command.institutionId,
        },
        select: { session_label: true },
      }),
    ]);
    if (institution === null || programme === null || session === null) return;
    for (const member of members) {
      const user = await tx.users.findFirst({
        where: {
          id: member.student_user_id,
          institution_id: command.institutionId,
        },
        select: { email: true, full_name: true },
      });
      if (user === null) continue;
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: command.institutionId,
          event_type: SHARED_DOCUMENT_NOTIFICATION_EVENT,
          aggregate_type: "shared_group_document",
          aggregate_id: input.documentId,
          payload_jsonb: {
            institution_id: command.institutionId,
            institution_name: institution.name,
            email: user.email,
            full_name: user.full_name,
            programme_name: programme.name,
            programme_code: programme.code,
            academic_session_label: session.session_label,
            deep_link_path: `/projects/${context.group.project_id}/workspace`,
            project_id: context.group.project_id,
            group_code: context.group.group_code,
            action: input.action,
            revision_number: input.revisionNumber,
          } satisfies Prisma.InputJsonObject,
        },
      });
    }
  }

  async listSharedDocuments(
    command: ListSharedDocumentsCommand,
  ): Promise<ListSharedDocumentsResult> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.resolveGroup(tx, command, command.groupId);
        const rows = await tx.shared_group_documents.findMany({
          where: {
            institution_id: command.institutionId,
            group_id: context.group.id,
            project_id: context.group.project_id,
            ...(command.query.status === "ALL"
              ? {}
              : { status: command.query.status }),
            ...(command.query.target_milestone_id !== undefined
              ? { target_milestone_id: command.query.target_milestone_id }
              : {}),
          },
          orderBy: [{ updated_at: "desc" }, { id: "desc" }],
          select: DOCUMENT_SELECT,
        });
        const offset = command.query.cursor ?? 0;
        const page = rows.slice(offset, offset + command.query.limit);
        const items: SharedDocumentWire[] = [];
        for (const row of page) {
          items.push(
            await this.serializeDocument(tx, command, context, row, false),
          );
        }
        return {
          group_id: context.group.id,
          project_id: context.group.project_id,
          group_code: context.group.group_code,
          metadata_only: context.metadataOnly,
          items,
          next_cursor:
            offset + page.length < rows.length
              ? offset + page.length
              : null,
        };
      },
    );
  }

  async getSharedDocument(
    command: GetSharedDocumentCommand,
  ): Promise<SharedDocumentDetailWire> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.resolveGroup(tx, command, command.groupId);
        const row = await this.loadDocument(
          tx,
          command,
          context,
          command.documentId,
        );
        const revisions = await tx.shared_group_document_revisions.findMany({
          where: {
            institution_id: command.institutionId,
            shared_document_id: row.id,
          },
          orderBy: { revision_number: "asc" },
          select: REVISION_SELECT,
        });
        const items: SharedDocumentRevisionWire[] = [];
        for (const revision of revisions) {
          items.push(
            await this.serializeRevision(
              tx,
              command,
              revision,
              context.metadataOnly,
            ),
          );
        }
        return {
          ...(await this.serializeDocument(tx, command, context, row, false)),
          metadata_only: context.metadataOnly,
          revisions: items,
        };
      },
    );
  }

  async createSharedDocument(
    command: CreateSharedDocumentCommand,
  ): Promise<SharedDocumentWire> {
    assertCommandTenant(command);
    const token = uploadIdempotencyTokenSchema.parse(command.idempotencyToken);
    const preflight = await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.resolveGroup(tx, command, command.groupId);
        this.assertMember(context);
        this.assertWritable(context);
        await this.assertTargetMilestone(
          tx,
          command,
          context,
          command.body.target_milestone_id,
        );
        return context;
      },
    );

    const prepared = await this.documentService.prepareDocumentUpload({
      institutionId: command.institutionId,
      projectId: preflight.group.project_id,
      filePath: command.filePath,
      originalName: command.originalName,
    });
    try {
      const result = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx): Promise<{ wire: SharedDocumentWire; replay: boolean }> => {
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const context = await this.resolveGroup(tx, command, command.groupId);
          this.assertMember(context);
          this.assertWritable(context);
          await this.assertTargetMilestone(
            tx,
            command,
            context,
            command.body.target_milestone_id,
          );
          const stored = await this.documentService.recordPreparedDocument(
            tx,
            {
              institutionId: command.institutionId,
              actor: command.actor,
              access: context.access,
              documentCategory: DocumentCategory.SHARED_GROUP_WORKING_DOC,
              idempotencyToken: token,
              prepared,
            },
          );
          if (stored.idempotent_replay) {
            const existing = await this.findByStorageObject(
              tx,
              command,
              context,
              stored.id,
            );
            if (existing === null) {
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
            return {
              wire: await this.serializeDocument(
                tx,
                command,
                context,
                existing,
                true,
              ),
              replay: true,
            };
          }
          const now = new Date();
          const document = await tx.shared_group_documents.create({
            data: {
              institution_id: command.institutionId,
              group_id: context.group.id,
              project_id: context.group.project_id,
              document_title: command.body.document_title,
              target_milestone_id: command.body.target_milestone_id ?? null,
              current_revision_number: 1,
              latest_storage_object_id: stored.id,
              last_uploaded_by_user_id: command.actor.userId,
              status: "ACTIVE",
              created_at: now,
              updated_at: now,
            },
            select: DOCUMENT_SELECT,
          });
          await tx.shared_group_document_revisions.create({
            data: {
              institution_id: command.institutionId,
              shared_document_id: document.id,
              revision_number: 1,
              storage_object_id: stored.id,
              uploaded_by_user_id: command.actor.userId,
              revision_notes: command.body.revision_notes ?? null,
              created_at: now,
            },
          });
          await this.audit(tx, command, context, {
            actionCode: AUDIT_ACTIONS.SHARED_DOCUMENT_CREATED,
            documentId: document.id,
            resultingState: {
              group_id: context.group.id,
              revision_number: 1,
              storage_object_id: stored.id,
              target_milestone_id: document.target_milestone_id,
              status: document.status,
            },
          });
          await this.notifyMembers(tx, command, context, {
            documentId: document.id,
            action: "CREATED",
            revisionNumber: 1,
          });
          return {
            wire: await this.serializeDocument(
              tx,
              command,
              context,
              document,
              false,
            ),
            replay: false,
          };
        },
      );
      if (result.replay) {
        await this.documentService.discardPreparedDocument(prepared);
      }
      return result.wire;
    } catch (error) {
      await this.documentService.discardPreparedDocument(prepared);
      throw error;
    }
  }

  private async findByStorageObject(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: GroupContext,
    storageObjectId: string,
  ): Promise<DocumentRow | null> {
    const revision = await tx.shared_group_document_revisions.findFirst({
      where: {
        institution_id: command.institutionId,
        storage_object_id: storageObjectId,
      },
      select: { shared_document_id: true },
    });
    if (revision === null) return null;
    return tx.shared_group_documents.findFirst({
      where: {
        id: revision.shared_document_id,
        institution_id: command.institutionId,
        group_id: context.group.id,
        project_id: context.group.project_id,
      },
      select: DOCUMENT_SELECT,
    });
  }

  async reviseSharedDocument(
    command: ReviseSharedDocumentCommand,
  ): Promise<SharedDocumentWire> {
    assertCommandTenant(command);
    const token = uploadIdempotencyTokenSchema.parse(command.idempotencyToken);
    const preflight = await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.resolveGroup(tx, command, command.groupId);
        this.assertMember(context);
        this.assertWritable(context);
        const document = await this.loadDocument(
          tx,
          command,
          context,
          command.documentId,
        );
        this.assertActive(document);
        return context;
      },
    );

    const prepared = await this.documentService.prepareDocumentUpload({
      institutionId: command.institutionId,
      projectId: preflight.group.project_id,
      filePath: command.filePath,
      originalName: command.originalName,
    });
    try {
      const result = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx): Promise<{ wire: SharedDocumentWire; replay: boolean }> => {
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const context = await this.resolveGroup(tx, command, command.groupId);
          this.assertMember(context);
          this.assertWritable(context);
          const document = await this.loadDocument(
            tx,
            command,
            context,
            command.documentId,
          );
          const stored = await this.documentService.recordPreparedDocument(
            tx,
            {
              institutionId: command.institutionId,
              actor: command.actor,
              access: context.access,
              documentCategory: DocumentCategory.SHARED_GROUP_WORKING_DOC,
              idempotencyToken: token,
              prepared,
            },
          );
          if (stored.idempotent_replay) {
            const existing = await this.findByStorageObject(
              tx,
              command,
              context,
              stored.id,
            );
            if (existing === null || existing.id !== document.id) {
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
            return {
              wire: await this.serializeDocument(
                tx,
                command,
                context,
                existing,
                true,
              ),
              replay: true,
            };
          }
          this.assertActive(document);
          const now = new Date();
          const revisionNumber = document.current_revision_number + 1;
          await tx.shared_group_document_revisions.create({
            data: {
              institution_id: command.institutionId,
              shared_document_id: document.id,
              revision_number: revisionNumber,
              storage_object_id: stored.id,
              uploaded_by_user_id: command.actor.userId,
              revision_notes: command.body.revision_notes ?? null,
              created_at: now,
            },
          });
          const updated = await tx.shared_group_documents.update({
            where: { id: document.id },
            data: {
              current_revision_number: revisionNumber,
              latest_storage_object_id: stored.id,
              last_uploaded_by_user_id: command.actor.userId,
              updated_at: now,
            },
            select: DOCUMENT_SELECT,
          });
          await this.audit(tx, command, context, {
            actionCode: AUDIT_ACTIONS.SHARED_DOCUMENT_REVISED,
            documentId: document.id,
            previousState: {
              revision_number: document.current_revision_number,
            },
            resultingState: {
              group_id: context.group.id,
              revision_number: revisionNumber,
              storage_object_id: stored.id,
              status: updated.status,
            },
          });
          await this.notifyMembers(tx, command, context, {
            documentId: document.id,
            action: "REVISED",
            revisionNumber,
          });
          return {
            wire: await this.serializeDocument(
              tx,
              command,
              context,
              updated,
              false,
            ),
            replay: false,
          };
        },
      );
      if (result.replay) {
        await this.documentService.discardPreparedDocument(prepared);
      }
      return result.wire;
    } catch (error) {
      await this.documentService.discardPreparedDocument(prepared);
      throw error;
    }
  }

  private assertActive(document: DocumentRow): void {
    if (document.status !== "ACTIVE") {
      throw new AppError(
        ERROR_CODES.SHARED_DOCUMENT_STATE_CONFLICT,
        "This shared document is archived; its revisions remain downloadable but it cannot be revised or promoted (decision 13).",
      );
    }
  }

  async patchSharedDocument(
    command: PatchSharedDocumentCommand,
  ): Promise<SharedDocumentWire> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.resolveGroup(tx, command, command.groupId);
        this.assertMember(context);
        this.assertWritable(context);
        const document = await this.loadDocument(
          tx,
          command,
          context,
          command.documentId,
        );
        await this.assertTargetMilestone(
          tx,
          command,
          context,
          command.body.target_milestone_id,
        );
        const nextTitle =
          command.body.document_title ?? document.document_title;
        const nextMilestone =
          command.body.target_milestone_id === undefined
            ? document.target_milestone_id
            : command.body.target_milestone_id;
        if (
          nextTitle === document.document_title &&
          nextMilestone === document.target_milestone_id
        ) {
          // No-op patch writes no audit (F-14 precedent).
          return this.serializeDocument(tx, command, context, document, false);
        }
        const updated = await tx.shared_group_documents.update({
          where: { id: document.id },
          data: {
            document_title: nextTitle,
            target_milestone_id: nextMilestone,
            updated_at: new Date(),
          },
          select: DOCUMENT_SELECT,
        });
        await this.audit(tx, command, context, {
          actionCode: AUDIT_ACTIONS.SHARED_DOCUMENT_REVISED,
          documentId: document.id,
          previousState: {
            target_milestone_id: document.target_milestone_id,
            revision_number: document.current_revision_number,
          },
          resultingState: {
            group_id: context.group.id,
            target_milestone_id: updated.target_milestone_id,
            revision_number: updated.current_revision_number,
            metadata_only_change: true,
            status: updated.status,
          },
        });
        return this.serializeDocument(tx, command, context, updated, false);
      },
    );
  }

  async archiveSharedDocument(
    command: ArchiveSharedDocumentCommand,
  ): Promise<SharedDocumentWire> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.resolveGroup(tx, command, command.groupId);
        this.assertMember(context);
        this.assertWritable(context);
        const document = await this.loadDocument(
          tx,
          command,
          context,
          command.documentId,
        );
        if (document.status === "ARCHIVED") {
          // Idempotent: already archived writes no audit.
          return this.serializeDocument(tx, command, context, document, false);
        }
        const updated = await tx.shared_group_documents.update({
          where: { id: document.id },
          data: { status: "ARCHIVED", updated_at: new Date() },
          select: DOCUMENT_SELECT,
        });
        await this.audit(tx, command, context, {
          actionCode: AUDIT_ACTIONS.SHARED_DOCUMENT_ARCHIVED,
          documentId: document.id,
          previousState: { status: document.status },
          resultingState: {
            group_id: context.group.id,
            revision_number: updated.current_revision_number,
            status: updated.status,
          },
        });
        return this.serializeDocument(tx, command, context, updated, false);
      },
    );
  }

  /**
   * Promote a shared revision to a formal submission (FR-126,
   * AC-F37-02): designated submitter only (BR-08). The revision's
   * bytes are copied to a temp file and run through the Step 3
   * submission flow, which re-validates/scans and records a brand-new
   * immutable storage object — the formal version never aliases the
   * shared object, so archiving the shared document cannot affect it
   * (BR-11). Provenance IDs ride the submission audit.
   */
  async promoteSharedDocument(
    command: PromoteSharedDocumentCommand,
  ): Promise<SubmissionVersionWire> {
    assertCommandTenant(command);
    uploadIdempotencyTokenSchema.parse(command.idempotencyToken);
    const source = await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.resolveGroup(tx, command, command.groupId);
        assertFormalSubmitter(context.access);
        this.assertWritable(context);
        const document = await this.loadDocument(
          tx,
          command,
          context,
          command.documentId,
        );
        this.assertActive(document);
        const revisionNumber =
          command.body.revision_number ?? document.current_revision_number;
        const revision = await tx.shared_group_document_revisions.findFirst({
          where: {
            institution_id: command.institutionId,
            shared_document_id: document.id,
            revision_number: revisionNumber,
          },
          select: REVISION_SELECT,
        });
        if (revision === null) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            "The selected shared document revision does not exist.",
            [
              {
                field: "revision_number",
                message: "Unknown revision for this document.",
              },
            ],
          );
        }
        const storageObject = await tx.storage_objects.findFirst({
          where: {
            id: revision.storage_object_id,
            institution_id: command.institutionId,
            project_id: context.group.project_id,
            document_category: DocumentCategory.SHARED_GROUP_WORKING_DOC,
          },
          select: {
            storage_object_key: true,
            sanitized_file_name: true,
            malware_scan_status: true,
          },
        });
        if (
          storageObject === null ||
          storageObject.malware_scan_status !== "CLEAN"
        ) {
          throw new AppError(
            ERROR_CODES.DOCUMENT_NOT_AVAILABLE,
            "The selected shared document revision is not available for promotion.",
          );
        }
        return {
          context,
          document,
          revision,
          storageKey: storageObject.storage_object_key,
          fileName: storageObject.sanitized_file_name,
        };
      },
    );

    const tempDir = await mkdtemp(join(tmpdir(), "clario-promote-"));
    const tempPath = join(tempDir, `${randomUUID()}-${source.fileName}`);
    try {
      const stream = await this.documentService.openDownloadStream(
        source.storageKey,
      );
      await pipeline(stream, createWriteStream(tempPath));
      const provenanceNote = `Promoted from shared document ${source.document.id} revision ${String(source.revision.revision_number)} (${source.revision.id}).`;
      const notes =
        command.body.submission_notes === undefined
          ? provenanceNote
          : `${command.body.submission_notes}\n${provenanceNote}`;
      return await this.submissionService.submitSubmission({
        institutionId: command.institutionId,
        tenantContext: command.tenantContext,
        actor: command.actor,
        appointmentId: command.appointmentId,
        projectId: source.context.group.project_id,
        milestoneId: command.body.milestone_id,
        filePath: tempPath,
        originalName: source.fileName,
        idempotencyToken: command.idempotencyToken,
        body: {
          submission_notes: notes.slice(0, 2000),
          revision_summary: command.body.revision_summary,
        },
        promotedFrom: {
          sharedDocumentId: source.document.id,
          sharedDocumentRevisionId: source.revision.id,
          sharedDocumentRevisionNumber: source.revision.revision_number,
        },
      });
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
}
