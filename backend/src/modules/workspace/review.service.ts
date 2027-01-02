import {
  AcademicSessionStatus,
  DiscussionEntryType,
  DocumentCategory,
  MilestoneType,
  ProjectLifecycleStatus,
  ProjectMilestoneState,
  ResultApprovalStatus,
  RoleCode,
  type AllowedFileExtension,
  type SubmissionReviewDecision,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import {
  DISCUSSION_ENTRY_NOTIFICATION_EVENT,
  SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import { loadCoordinatorScope } from "../coordinator/coordinator-scope.js";
import type {
  CoordinatorScope,
  ProjectAccess,
} from "../coordinator/coordinator.types.js";
import {
  deriveIsOverdue,
  materialiseProjectMilestoneStates,
} from "../coordinator/milestone-state.js";
import {
  assertProjectRelationship,
  assertProjectWritable,
  loadProjectAccess,
} from "../coordinator/project-access.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import type {
  DocumentService,
  WorkspaceDependencies,
} from "./document.service.js";
import type {
  DiscussionEntryWire,
  ListDiscussionsCommand,
  ListDiscussionsResult,
  PostDiscussionCommand,
  ReviewSubmissionCommand,
  ReviewSubmissionResultWire,
} from "./review.types.js";
import type {
  PreparedDocumentUpload,
  WorkspaceCommandBase,
} from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Supervisor review, feedback and discussions (F-33/F-34,
 * FR-106–FR-115), Slice 5 Step 4.
 *
 * Review is the assigned supervisor's alone (ACTIVE supervision
 * history; coordinator read-only monitoring BR-26/decision 6,
 * unassigned/former supervisor denied SEC-12). Only the latest version
 * in SUBMITTED_AWAITING_REVIEW is reviewable — a superseded or already
 * decided version is a 409 conflict, never a silent no-op. APPROVED
 * sets approved_version_id/approved_at and unlocks the next milestone
 * (BR-10); final approval marks the examination document by
 * derivation (FR-107, decision 10) and leaves lifecycle at
 * FINAL_SUBMITTED (decision 11). REVISIONS_REQUESTED/REJECTED require
 * substantive feedback (AC-F33-03) and re-open resubmission (FR-106).
 * Feedback is a FORMAL_REVIEW_FEEDBACK discussion entry bound to the
 * version (FR-111), optionally with an annotated attachment through
 * the Step 0 pipeline (SUPERVISOR_FEEDBACK_ATTACHMENT).
 *
 * Discussions are version-bound only (BR-27 — no free-floating chat):
 * any active group member may discuss (FR-112, BR-08 does not apply),
 * the assigned supervisor may discuss and post formal feedback;
 * coordinators and IA/PA are blocked from reading and posting
 * (FR-114/BR-25) — denial, not redaction. Append-only in v1
 * (decision 12): no edit/delete route exists. Audit and outbox carry
 * IDs/status/decision only — feedback and comment text never enter
 * either (FR-248). Writes require an ACTIVE session (CLOSED read-only
 * AC-F12-03, UPCOMING config-only decision 20); reads stay open.
 */

const PARTICIPANTS = [
  "OWNER_STUDENT",
  "GROUP_MEMBER",
  "DESIGNATED_SUBMITTER",
  "ASSIGNED_SUPERVISOR",
] as const;

interface VersionContext {
  access: ProjectAccess;
  version: {
    id: string;
    milestone_id: string;
    version_number: number;
    review_decision: string;
    project_milestone_state_id: string;
  };
  milestone: {
    id: string;
    sequence_number: number;
    title: string;
    milestone_type: string;
  };
  state: {
    id: string;
    progress_state: string;
    effective_deadline_utc: Date;
    latest_version_number: number;
  } | null;
  lifecycleStatus: string;
  resultsPublished: boolean;
}

interface EntryRow {
  id: string;
  submission_version_id: string;
  author_user_id: string;
  author_role: string;
  entry_type: string;
  comment_body: string;
  annotated_attachment_object_id: string | null;
  created_at: Date;
}

const ENTRY_SELECT = {
  id: true,
  submission_version_id: true,
  author_user_id: true,
  author_role: true,
  entry_type: true,
  comment_body: true,
  annotated_attachment_object_id: true,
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

export class ReviewService {
  private readonly deps: WorkspaceDependencies;
  private readonly documentService: DocumentService;

  constructor(options: {
    dependencies: WorkspaceDependencies;
    documentService: DocumentService;
  }) {
    this.deps = options.dependencies;
    this.documentService = options.documentService;
  }

  private async resolveAccess(
    tx: Tx,
    command: WorkspaceCommandBase,
    projectId: string,
  ): Promise<ProjectAccess> {
    let coordinatorScope: CoordinatorScope | undefined;
    if (command.actor.activeRole === RoleCode.PROJECT_COORDINATOR) {
      if (command.appointmentId === null) {
        throw new AppError(
          ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
          "Coordinator project access requires a bound appointment (BR-03).",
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
    });
  }

  private async loadContext(
    tx: Tx,
    command: WorkspaceCommandBase,
    projectId: string,
    versionId: string,
  ): Promise<VersionContext> {
    const access = await this.resolveAccess(tx, command, projectId);
    const version = await tx.submission_versions.findFirst({
      where: {
        id: versionId,
        institution_id: command.institutionId,
        project_id: projectId,
      },
      select: {
        id: true,
        milestone_id: true,
        version_number: true,
        review_decision: true,
        project_milestone_state_id: true,
      },
    });
    if (version === null) {
      // Cross-project/cross-tenant version ids are indistinguishable 404s.
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Submission version not found.",
      );
    }
    const [milestone, state, project] = await Promise.all([
      tx.programme_milestones.findFirst({
        where: {
          id: version.milestone_id,
          institution_id: command.institutionId,
          programme_id: access.project.programmeId,
          academic_session_id: access.project.academicSessionId,
        },
        select: {
          id: true,
          sequence_number: true,
          title: true,
          milestone_type: true,
        },
      }),
      tx.project_milestone_states.findFirst({
        where: {
          id: version.project_milestone_state_id,
          institution_id: command.institutionId,
          project_id: projectId,
        },
        select: {
          id: true,
          progress_state: true,
          effective_deadline_utc: true,
          latest_version_number: true,
        },
      }),
      tx.projects.findFirst({
        where: { id: projectId, institution_id: command.institutionId },
        select: {
          lifecycle_status: true,
          result_approval_status: true,
          published_at: true,
        },
      }),
    ]);
    if (milestone === null || project === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Submission version not found.",
      );
    }
    return {
      access,
      version,
      milestone,
      state,
      lifecycleStatus: project.lifecycle_status as string,
      resultsPublished:
        project.published_at !== null ||
        project.result_approval_status === ResultApprovalStatus.PUBLISHED ||
        project.lifecycle_status ===
          ProjectLifecycleStatus.RESULTS_PUBLISHED ||
        project.lifecycle_status === ProjectLifecycleStatus.COMPLETED,
    };
  }

  /** ACTIVE-session write gate shared by review + discussion posts. */
  private assertWriteOpen(context: VersionContext): void {
    assertProjectWritable(context.access);
    if (
      context.access.project.academicSessionStatus !==
      AcademicSessionStatus.ACTIVE
    ) {
      throw new AppError(
        ERROR_CODES.MILESTONE_LOCKED,
        "Review and discussion open only while the academic session is ACTIVE (decision 20).",
      );
    }
    if (context.resultsPublished) {
      throw new AppError(
        ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
        "Results are published for this project; review is locked (FR-145).",
      );
    }
  }

  private assertReviewable(context: VersionContext): void {
    assertProjectRelationship(context.access, ["ASSIGNED_SUPERVISOR"]);
    this.assertWriteOpen(context);
    const isLatest =
      context.state !== null &&
      context.version.version_number ===
        context.state.latest_version_number;
    if (
      !isLatest ||
      context.version.review_decision !== "PENDING" ||
      context.state?.progress_state !==
        ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW
    ) {
      throw new AppError(
        ERROR_CODES.SUBMISSION_REVIEW_STATE_CONFLICT,
        "Only the latest version awaiting supervisor review can be reviewed (FR-109).",
      );
    }
  }

  private async prepareAttachment(
    command: WorkspaceCommandBase & { projectId: string },
    attachment:
      | { filePath: string; originalName: string }
      | undefined,
  ): Promise<PreparedDocumentUpload | null> {
    if (attachment === undefined) return null;
    return this.documentService.prepareDocumentUpload({
      institutionId: command.institutionId,
      projectId: command.projectId,
      filePath: attachment.filePath,
      originalName: attachment.originalName,
    });
  }

  private async recordAttachment(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: VersionContext,
    prepared: PreparedDocumentUpload | null,
    idempotencyToken: string | undefined,
  ): Promise<string | null> {
    if (prepared === null) return null;
    const stored = await this.documentService.recordPreparedDocument(tx, {
      institutionId: command.institutionId,
      actor: command.actor,
      access: context.access,
      documentCategory: DocumentCategory.SUPERVISOR_FEEDBACK_ATTACHMENT,
      idempotencyToken: idempotencyToken ?? "",
      prepared,
    });
    if (stored.idempotent_replay) {
      // Token already recorded a document elsewhere: never alias it.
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
    return stored.id;
  }

  async reviewSubmission(
    command: ReviewSubmissionCommand,
  ): Promise<ReviewSubmissionResultWire> {
    assertCommandTenant(command);
    if (
      command.attachment !== undefined &&
      command.body.feedback === undefined
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "An annotated attachment accompanies written feedback (FR-111).",
        [{ field: "feedback", message: "Feedback is required with an attachment." }],
      );
    }
    // Preflight: authorize + gate before any bytes are stored.
    await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(
          tx,
          command,
          command.projectId,
          command.versionId,
        );
        this.assertReviewable(context);
      },
    );

    const prepared = await this.prepareAttachment(
      command,
      command.attachment,
    );
    try {
      const result = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx): Promise<ReviewSubmissionResultWire> => {
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const context = await this.loadContext(
            tx,
            command,
            command.projectId,
            command.versionId,
          );
          this.assertReviewable(context);
          const state = context.state;
          if (state === null) {
            throw new AppError(
              ERROR_CODES.SUBMISSION_REVIEW_STATE_CONFLICT,
              "Only the latest version awaiting supervisor review can be reviewed (FR-109).",
            );
          }
          const decision: SubmissionReviewDecision = command.body.decision;
          const now = new Date();
          const attachmentObjectId = await this.recordAttachment(
            tx,
            command,
            context,
            prepared,
            command.attachment?.idempotencyToken,
          );

          await tx.submission_versions.update({
            where: { id: context.version.id },
            data: {
              review_decision: decision,
              reviewed_by_supervisor_id: command.actor.userId,
              reviewed_at: now,
            },
          });

          let feedbackEntryId: string | null = null;
          if (command.body.feedback !== undefined) {
            const entry = await tx.submission_discussions.create({
              data: {
                institution_id: command.institutionId,
                project_id: command.projectId,
                submission_version_id: context.version.id,
                author_user_id: command.actor.userId,
                author_role: RoleCode.PROJECT_SUPERVISOR,
                entry_type: DiscussionEntryType.FORMAL_REVIEW_FEEDBACK,
                comment_body: command.body.feedback,
                annotated_attachment_object_id: attachmentObjectId,
              },
              select: { id: true },
            });
            feedbackEntryId = entry.id;
          }

          const progressState =
            decision === "APPROVED"
              ? ProjectMilestoneState.APPROVED
              : decision === "REVISIONS_REQUESTED"
                ? ProjectMilestoneState.REVISIONS_REQUESTED
                : ProjectMilestoneState.REJECTED;
          const isOverdue =
            decision === "APPROVED"
              ? false
              : deriveIsOverdue({
                  progressState,
                  effectiveDeadlineUtc: state.effective_deadline_utc,
                  now,
                });
          await tx.project_milestone_states.update({
            where: { id: state.id },
            data: {
              progress_state: progressState,
              ...(decision === "APPROVED"
                ? {
                    approved_version_id: context.version.id,
                    approved_at: now,
                  }
                : {}),
              is_overdue: isOverdue,
              overdue_detected_at: isOverdue ? now : null,
              updated_at: now,
            },
          });

          let nextMilestone: ReviewSubmissionResultWire["next_milestone"] =
            null;
          if (decision === "APPROVED") {
            nextMilestone = await this.unlockNextMilestone(
              tx,
              command,
              context,
              now,
            );
          }

          await appendScopedAudit(
            this.deps.auditWriter.appendAuditRecord,
            tx,
            {
              institutionId: command.institutionId,
              programmeId: context.access.project.programmeId,
              academicSessionId: context.access.project.academicSessionId,
              projectId: command.projectId,
              actor: command.actor,
              actionCode: AUDIT_ACTIONS.SUBMISSION_REVIEWED,
              targetEntityType: "submission_version",
              targetEntityId: context.version.id,
              previousState: {
                review_decision: context.version.review_decision,
                progress_state: state.progress_state,
              },
              resultingState: {
                milestone_id: context.milestone.id,
                version_number: context.version.version_number,
                decision,
                progress_state: progressState,
                feedback_entry_id: feedbackEntryId,
                annotated_attachment_object_id: attachmentObjectId,
                next_milestone_id: nextMilestone?.milestone_id ?? null,
                next_milestone_progress_state:
                  nextMilestone?.progress_state ?? null,
              },
              isConfidentialAcademicPayload: true,
            },
          );

          await this.notifyStudents(tx, command, context, {
            eventType: SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT,
            extra: {
              version_number: context.version.version_number,
              decision,
            },
          });

          const reviewer = await tx.users.findFirst({
            where: {
              id: command.actor.userId,
              institution_id: command.institutionId,
            },
            select: { full_name: true },
          });
          return {
            submission_version_id: context.version.id,
            project_id: command.projectId,
            milestone_id: context.milestone.id,
            milestone_title: context.milestone.title,
            milestone_sequence_number: context.milestone.sequence_number,
            milestone_type: context.milestone
              .milestone_type as MilestoneType,
            version_number: context.version.version_number,
            decision,
            progress_state: progressState,
            reviewed_by_supervisor_id: command.actor.userId,
            reviewed_by_full_name: reviewer?.full_name ?? null,
            reviewed_at_utc: now.toISOString(),
            feedback_entry_id: feedbackEntryId,
            annotated_attachment_object_id: attachmentObjectId,
            next_milestone: nextMilestone,
            is_examination_document:
              decision === "APPROVED" &&
              context.milestone.milestone_type ===
                MilestoneType.FINAL_SUBMISSION,
            lifecycle_status: context.lifecycleStatus,
          };
        },
      );
      return result;
    } catch (error) {
      if (prepared !== null) {
        await this.documentService.discardPreparedDocument(prepared);
      }
      throw error;
    }
  }

  /** BR-10: approval unlocks the next milestone (materialise backstop). */
  private async unlockNextMilestone(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: VersionContext,
    now: Date,
  ): Promise<ReviewSubmissionResultWire["next_milestone"]> {
    await materialiseProjectMilestoneStates(tx, {
      institutionId: command.institutionId,
      programmeId: context.access.project.programmeId,
      academicSessionId: context.access.project.academicSessionId,
      projectId: context.access.project.id,
      now,
    });
    const next = await tx.project_milestone_states.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: context.access.project.id,
        sequence_number: context.milestone.sequence_number + 1,
      },
      select: {
        id: true,
        milestone_id: true,
        sequence_number: true,
        progress_state: true,
        effective_deadline_utc: true,
      },
    });
    if (next === null) return null;
    const milestone = await tx.programme_milestones.findFirst({
      where: { id: next.milestone_id, institution_id: command.institutionId },
      select: { title: true },
    });
    let progressState = next.progress_state as ProjectMilestoneState;
    if (progressState === ProjectMilestoneState.LOCKED) {
      progressState = ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED;
      const isOverdue = deriveIsOverdue({
        progressState,
        effectiveDeadlineUtc: next.effective_deadline_utc,
        now,
      });
      await tx.project_milestone_states.update({
        where: { id: next.id },
        data: {
          progress_state: progressState,
          is_overdue: isOverdue,
          overdue_detected_at: isOverdue ? now : null,
          updated_at: now,
        },
      });
    }
    return {
      milestone_id: next.milestone_id,
      sequence_number: next.sequence_number,
      title: milestone?.title ?? "",
      progress_state: progressState,
    };
  }

  async listDiscussions(
    command: ListDiscussionsCommand,
  ): Promise<ListDiscussionsResult> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(
          tx,
          command,
          command.projectId,
          command.versionId,
        );
        // FR-114: coordinator/IA/PA blocked — denial, not redaction.
        assertProjectRelationship(context.access, PARTICIPANTS);
        let cursorFilter: Prisma.submission_discussionsWhereInput = {};
        if (command.query.cursor !== undefined) {
          const cursorRow = await tx.submission_discussions.findFirst({
            where: {
              id: command.query.cursor,
              institution_id: command.institutionId,
              submission_version_id: command.versionId,
            },
            select: { id: true, created_at: true },
          });
          if (cursorRow === null) {
            throw new AppError(
              ERROR_CODES.VALIDATION_ERROR,
              "Discussion cursor does not belong to this thread.",
              [{ field: "cursor", message: "Invalid cursor." }],
            );
          }
          cursorFilter = {
            OR: [
              { created_at: { gt: cursorRow.created_at } },
              {
                created_at: cursorRow.created_at,
                id: { gt: cursorRow.id },
              },
            ],
          };
        }
        const rows = await tx.submission_discussions.findMany({
          where: {
            institution_id: command.institutionId,
            project_id: command.projectId,
            submission_version_id: command.versionId,
            ...cursorFilter,
          },
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          take: command.query.limit + 1,
          select: ENTRY_SELECT,
        });
        const page = rows.slice(0, command.query.limit);
        const items: DiscussionEntryWire[] = [];
        for (const row of page) {
          items.push(await this.serializeEntry(tx, command, context, row));
        }
        return {
          project_id: command.projectId,
          submission_version_id: command.versionId,
          milestone_id: context.milestone.id,
          milestone_title: context.milestone.title,
          milestone_sequence_number: context.milestone.sequence_number,
          version_number: context.version.version_number,
          items,
          next_cursor:
            rows.length > command.query.limit
              ? (page[page.length - 1]?.id ?? null)
              : null,
        };
      },
    );
  }

  async postDiscussion(
    command: PostDiscussionCommand,
  ): Promise<DiscussionEntryWire> {
    assertCommandTenant(command);
    const assertPostable = (context: VersionContext): void => {
      assertProjectRelationship(context.access, PARTICIPANTS);
      this.assertWriteOpen(context);
      if (
        command.body.entry_type ===
          DiscussionEntryType.FORMAL_REVIEW_FEEDBACK &&
        context.access.relationship !== "ASSIGNED_SUPERVISOR"
      ) {
        throw new AppError(
          ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
          "Formal review feedback is the assigned supervisor's alone (FR-111).",
        );
      }
      if (
        command.attachment !== undefined &&
        (context.access.relationship !== "ASSIGNED_SUPERVISOR" ||
          command.body.entry_type !==
            DiscussionEntryType.FORMAL_REVIEW_FEEDBACK)
      ) {
        throw new AppError(
          ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
          "Annotated feedback attachments are the assigned supervisor's alone (FR-111).",
        );
      }
    };
    await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(
          tx,
          command,
          command.projectId,
          command.versionId,
        );
        assertPostable(context);
      },
    );

    const prepared = await this.prepareAttachment(
      command,
      command.attachment,
    );
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx): Promise<DiscussionEntryWire> => {
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const context = await this.loadContext(
            tx,
            command,
            command.projectId,
            command.versionId,
          );
          assertPostable(context);
          const attachmentObjectId = await this.recordAttachment(
            tx,
            command,
            context,
            prepared,
            command.attachment?.idempotencyToken,
          );
          const entry = await tx.submission_discussions.create({
            data: {
              institution_id: command.institutionId,
              project_id: command.projectId,
              submission_version_id: context.version.id,
              author_user_id: command.actor.userId,
              author_role: command.actor.activeRole,
              entry_type: command.body.entry_type,
              comment_body: command.body.comment_body,
              annotated_attachment_object_id: attachmentObjectId,
            },
            select: ENTRY_SELECT,
          });
          await appendScopedAudit(
            this.deps.auditWriter.appendAuditRecord,
            tx,
            {
              institutionId: command.institutionId,
              programmeId: context.access.project.programmeId,
              academicSessionId: context.access.project.academicSessionId,
              projectId: command.projectId,
              actor: command.actor,
              actionCode: AUDIT_ACTIONS.DISCUSSION_ENTRY_POSTED,
              targetEntityType: "submission_discussion",
              targetEntityId: entry.id,
              resultingState: {
                submission_version_id: context.version.id,
                milestone_id: context.milestone.id,
                version_number: context.version.version_number,
                entry_type: entry.entry_type,
                annotated_attachment_object_id: attachmentObjectId,
              },
              isConfidentialAcademicPayload: true,
            },
          );
          // Counterpart notification (FR-115): supervisor → students,
          // student → assigned supervisor. Summary + deep link only.
          if (context.access.relationship === "ASSIGNED_SUPERVISOR") {
            await this.notifyStudents(tx, command, context, {
              eventType: DISCUSSION_ENTRY_NOTIFICATION_EVENT,
              extra: { entry_type: entry.entry_type },
              aggregateId: entry.id,
            });
          } else {
            await this.notifySupervisor(tx, command, context, entry);
          }
          return this.serializeEntry(tx, command, context, entry);
        },
      );
    } catch (error) {
      if (prepared !== null) {
        await this.documentService.discardPreparedDocument(prepared);
      }
      throw error;
    }
  }

  private async serializeEntry(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: VersionContext,
    row: EntryRow,
  ): Promise<DiscussionEntryWire> {
    const [author, attachment] = await Promise.all([
      tx.users.findFirst({
        where: {
          id: row.author_user_id,
          institution_id: command.institutionId,
        },
        select: { full_name: true },
      }),
      row.annotated_attachment_object_id === null
        ? Promise.resolve(null)
        : tx.storage_objects.findFirst({
            where: {
              id: row.annotated_attachment_object_id,
              institution_id: command.institutionId,
            },
            select: {
              sanitized_file_name: true,
              validated_extension: true,
              file_size_bytes: true,
            },
          }),
    ]);
    return {
      id: row.id,
      project_id: context.access.project.id,
      submission_version_id: row.submission_version_id,
      milestone_id: context.milestone.id,
      milestone_title: context.milestone.title,
      milestone_sequence_number: context.milestone.sequence_number,
      version_number: context.version.version_number,
      entry_type: row.entry_type as DiscussionEntryType,
      author_user_id: row.author_user_id,
      author_full_name: author?.full_name ?? null,
      author_role: row.author_role as RoleCode,
      comment_body: row.comment_body,
      annotated_attachment:
        row.annotated_attachment_object_id === null
          ? null
          : {
              storage_object_id: row.annotated_attachment_object_id,
              download_path: `/api/v1/documents/${row.annotated_attachment_object_id}/download`,
              sanitized_file_name: attachment?.sanitized_file_name ?? null,
              validated_extension: (attachment?.validated_extension ??
                "pdf") as AllowedFileExtension,
              file_size_bytes: Number(attachment?.file_size_bytes ?? 0n),
            },
      created_at_utc: row.created_at.toISOString(),
    };
  }

  private async notificationBase(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: VersionContext,
  ): Promise<Record<string, unknown> | null> {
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
    if (institution === null || programme === null || session === null) {
      return null;
    }
    return {
      institution_id: command.institutionId,
      institution_name: institution.name,
      programme_name: programme.name,
      programme_code: programme.code,
      academic_session_label: session.session_label,
      deep_link_path: `/projects/${context.access.project.id}/workspace`,
      project_id: context.access.project.id,
      milestone_title: context.milestone.title,
    };
  }

  private async notifyStudents(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: VersionContext,
    input: {
      eventType: string;
      extra: Record<string, unknown>;
      aggregateId?: string;
    },
  ): Promise<void> {
    const base = await this.notificationBase(tx, command, context);
    if (base === null) return;
    const registrations = await tx.student_project_registrations.findMany({
      where: {
        institution_id: command.institutionId,
        project_id: context.access.project.id,
      },
      select: { student_user_id: true },
    });
    const userIds = [...new Set(registrations.map((r) => r.student_user_id))];
    if (userIds.length === 0) return;
    const users = await tx.users.findMany({
      where: { id: { in: userIds }, institution_id: command.institutionId },
      select: { email: true, full_name: true },
    });
    for (const user of users) {
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: command.institutionId,
          event_type: input.eventType,
          aggregate_type: "submission_version",
          aggregate_id: input.aggregateId ?? context.version.id,
          payload_jsonb: {
            ...base,
            email: user.email,
            full_name: user.full_name,
            ...input.extra,
          } satisfies Prisma.InputJsonObject,
        },
      });
    }
  }

  private async notifySupervisor(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: VersionContext,
    entry: EntryRow,
  ): Promise<void> {
    const assignment = await tx.project_supervision_history.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: context.access.project.id,
        assignment_status: "ACTIVE",
      },
      select: { supervisor_user_id: true },
    });
    if (assignment === null) return;
    const base = await this.notificationBase(tx, command, context);
    if (base === null) return;
    const supervisor = await tx.users.findFirst({
      where: {
        id: assignment.supervisor_user_id,
        institution_id: command.institutionId,
      },
      select: { email: true, full_name: true },
    });
    if (supervisor === null) return;
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: command.institutionId,
        event_type: DISCUSSION_ENTRY_NOTIFICATION_EVENT,
        aggregate_type: "submission_version",
        aggregate_id: entry.id,
        payload_jsonb: {
          ...base,
          email: supervisor.email,
          full_name: supervisor.full_name,
          entry_type: entry.entry_type,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }
}
