import {
  AcademicSessionStatus,
  DocumentCategory,
  MilestoneType,
  ProjectLifecycleStatus,
  ProjectMilestoneState,
  ResultApprovalStatus,
  RoleCode,
  uploadIdempotencyTokenSchema,
  type AllowedFileExtension,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { SUBMISSION_RECEIVED_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import { loadCoordinatorScope } from "../coordinator/coordinator-scope.js";
import type {
  CoordinatorScope,
  ProjectAccess,
} from "../coordinator/coordinator.types.js";
import { formatDeadlineDisplay } from "../coordinator/milestone.serializer.js";
import {
  assertFormalSubmitter,
  assertProjectWritable,
  loadProjectAccess,
} from "../coordinator/project-access.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import type {
  DocumentService,
  WorkspaceDependencies,
} from "./document.service.js";
import {
  deriveOverrideStatus,
  recordLatePenaltyInTransaction,
} from "./late-penalty-calculation.js";
import type {
  ListSubmissionVersionsCommand,
  ListSubmissionVersionsResult,
  SubmissionVersionWire,
  SubmitSubmissionCommand,
} from "./submission.types.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Formal submissions, versions and late recording (F-32/F-35/F-43,
 * FR-102–FR-107, FR-116–FR-118, FR-145–FR-147), Slice 5 Step 3.
 *
 * Flow (DAT-03/DAT-05): authorize + gate in a read transaction (BR-08
 * owner/designated-submitter only, milestone in the project's
 * Programme+Session, state unlocked, topic/preceding milestone approved
 * per BR-10, session ACTIVE, results unpublished) → Step 0 pipeline
 * validates/scans/stores the bytes (per-milestone extensions) → one
 * recording transaction under the per-institution lifecycle lock
 * re-checks every gate, records the storage object immutable-formal,
 * creates the version (parent = previous, number = latest+1), records
 * server-receipt lateness deadline-exact (grace affects penalty only,
 * decision 16), moves the state to SUBMITTED_AWAITING_REVIEW, audits
 * and notifies the assigned supervisor via the outbox. A retry with
 * the same idempotency token returns the original version; concurrent
 * submissions for one milestone yield exactly one version, the loser
 * gets SUBMISSION_ALREADY_AWAITING_REVIEW and its bytes are discarded.
 * No delete/overwrite route exists; the preservation trigger backstops
 * (AC-F35-03). IA/PA are denied by PEP classification and again by
 * relationship here; coordinators read version history metadata-only
 * (decision 6); former supervisors lose access via ACTIVE history.
 */

const SUBMITTABLE_STATES: readonly string[] = [
  ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED,
  ProjectMilestoneState.REVISIONS_REQUESTED,
  ProjectMilestoneState.REJECTED,
];

interface MilestoneContext {
  access: ProjectAccess;
  milestone: {
    id: string;
    sequence_number: number;
    title: string;
    milestone_type: string;
    permitted_extensions: string[];
    programme_deadline_utc: Date;
  };
  state: {
    id: string;
    progress_state: string;
    effective_deadline_utc: Date;
    latest_version_number: number;
  } | null;
  approvedTopicTitle: string | null;
  lifecycleStatus: string;
  resultsPublished: boolean;
  institutionTimezone: string;
}

interface VersionRow {
  id: string;
  project_id: string;
  milestone_id: string;
  version_number: number;
  parent_version_id: string | null;
  storage_object_id: string;
  submitted_by_user_id: string;
  submission_notes: string | null;
  revision_summary_note: string | null;
  server_receipt_at: Date;
  effective_deadline_at_receipt: Date;
  is_late: boolean;
  late_duration_minutes: number;
  late_duration_days_ceil: number;
  review_decision: string;
  reviewed_by_supervisor_id: string | null;
  reviewed_at: Date | null;
}

const VERSION_SELECT = {
  id: true,
  project_id: true,
  milestone_id: true,
  version_number: true,
  parent_version_id: true,
  storage_object_id: true,
  submitted_by_user_id: true,
  submission_notes: true,
  revision_summary_note: true,
  server_receipt_at: true,
  effective_deadline_at_receipt: true,
  is_late: true,
  late_duration_minutes: true,
  late_duration_days_ceil: true,
  review_decision: true,
  reviewed_by_supervisor_id: true,
  reviewed_at: true,
} as const;

/** Deadline-exact lateness from server receipt (FR-146, decision 16). */
export function calculateLateness(
  serverReceiptUtc: Date,
  effectiveDeadlineUtc: Date,
): { isLate: boolean; lateDurationMinutes: number; lateDurationDaysCeil: number } {
  const lateMs = serverReceiptUtc.getTime() - effectiveDeadlineUtc.getTime();
  if (lateMs <= 0) {
    return { isLate: false, lateDurationMinutes: 0, lateDurationDaysCeil: 0 };
  }
  return {
    isLate: true,
    lateDurationMinutes: Math.ceil(lateMs / 60_000),
    lateDurationDaysCeil: Math.ceil(lateMs / 86_400_000),
  };
}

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

export class SubmissionService {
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
    milestoneId: string,
  ): Promise<MilestoneContext> {
    const access = await this.resolveAccess(tx, command, projectId);
    const [milestone, state, project, institution] = await Promise.all([
      tx.programme_milestones.findFirst({
        where: {
          id: milestoneId,
          institution_id: command.institutionId,
          programme_id: access.project.programmeId,
          academic_session_id: access.project.academicSessionId,
        },
        select: {
          id: true,
          sequence_number: true,
          title: true,
          milestone_type: true,
          permitted_extensions: true,
          programme_deadline_utc: true,
        },
      }),
      tx.project_milestone_states.findFirst({
        where: {
          institution_id: command.institutionId,
          project_id: projectId,
          milestone_id: milestoneId,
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
          approved_topic_title: true,
          lifecycle_status: true,
          result_approval_status: true,
          published_at: true,
        },
      }),
      tx.institutions.findFirst({
        where: { id: command.institutionId },
        select: { timezone_iana: true },
      }),
    ]);
    if (milestone === null || project === null) {
      // Cross-scope/cross-tenant milestone ids are indistinguishable 404s.
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Milestone not found.");
    }
    return {
      access,
      milestone,
      state,
      approvedTopicTitle: project.approved_topic_title,
      lifecycleStatus: project.lifecycle_status as string,
      resultsPublished:
        project.published_at !== null ||
        project.result_approval_status === ResultApprovalStatus.PUBLISHED ||
        project.lifecycle_status === ProjectLifecycleStatus.RESULTS_PUBLISHED ||
        project.lifecycle_status === ProjectLifecycleStatus.COMPLETED,
      institutionTimezone: institution?.timezone_iana ?? "Africa/Lagos",
    };
  }

  /** BR-10 gating backstop: topic (Milestone 1) / preceding approved. */
  private async assertGatingApproved(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: MilestoneContext,
  ): Promise<void> {
    if (context.milestone.sequence_number === 1) {
      if (context.approvedTopicTitle === null) {
        throw new AppError(
          ERROR_CODES.BR_10_PRECEDING_MILESTONE_NOT_APPROVED,
          "Milestone 1 unlocks only once the topic is approved (BR-10, FR-090).",
        );
      }
      return;
    }
    const previous = await tx.project_milestone_states.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: context.access.project.id,
        sequence_number: context.milestone.sequence_number - 1,
      },
      select: { progress_state: true },
    });
    if (previous?.progress_state !== ProjectMilestoneState.APPROVED) {
      throw new AppError(
        ERROR_CODES.BR_10_PRECEDING_MILESTONE_NOT_APPROVED,
        "This milestone unlocks only once the preceding milestone is approved (BR-10, FR-090).",
      );
    }
  }

  private async assertSubmittable(
    tx: Tx,
    command: SubmitSubmissionCommand,
    context: MilestoneContext,
  ): Promise<void> {
    assertFormalSubmitter(context.access);
    // CLOSED read-only / archived programme (AC-F12-03), then decision
    // 20: submissions are ACTIVE-session only (UPCOMING is config-only).
    assertProjectWritable(context.access);
    if (
      context.access.project.academicSessionStatus !==
      AcademicSessionStatus.ACTIVE
    ) {
      throw new AppError(
        ERROR_CODES.MILESTONE_LOCKED,
        "Formal submissions open only while the academic session is ACTIVE (FR-145).",
      );
    }
    if (context.resultsPublished) {
      throw new AppError(
        ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
        "Results are published for this project; submissions are locked (FR-145).",
      );
    }
    const progressState = context.state?.progress_state;
    if (progressState === ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW) {
      throw new AppError(
        ERROR_CODES.SUBMISSION_ALREADY_AWAITING_REVIEW,
        "A submission for this milestone is already awaiting supervisor review (FR-106).",
      );
    }
    if (progressState === ProjectMilestoneState.APPROVED) {
      throw new AppError(
        ERROR_CODES.MILESTONE_ALREADY_APPROVED,
        "This milestone is already approved; no further formal version can be submitted (FR-106).",
      );
    }
    await this.assertGatingApproved(tx, command, context);
    if (
      progressState === undefined ||
      !SUBMITTABLE_STATES.includes(progressState)
    ) {
      throw new AppError(
        ERROR_CODES.MILESTONE_LOCKED,
        "This milestone is locked and cannot accept a formal submission yet (FR-090).",
      );
    }
    const isResubmission =
      (context.state?.latest_version_number ?? 0) > 0 ||
      progressState === ProjectMilestoneState.REVISIONS_REQUESTED ||
      progressState === ProjectMilestoneState.REJECTED;
    if (isResubmission && command.body.revision_summary === undefined) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "A revision summary is required when resubmitting (FR-116).",
        [
          {
            field: "revision_summary",
            message: "Revision summary is required on resubmission.",
          },
        ],
      );
    }
  }

  private async findVersionByToken(
    tx: Tx,
    token: string,
  ): Promise<(VersionRow & { institution_id: string }) | null> {
    return tx.submission_versions.findFirst({
      where: { idempotency_upload_token: token },
      select: { ...VERSION_SELECT, institution_id: true },
    });
  }

  private assertTokenMatchesVersion(
    command: SubmitSubmissionCommand,
    existing: VersionRow & { institution_id: string },
  ): void {
    if (
      existing.institution_id !== command.institutionId ||
      existing.project_id !== command.projectId ||
      existing.milestone_id !== command.milestoneId ||
      existing.submitted_by_user_id !== command.actor.userId
    ) {
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "This idempotency token was already used for a different submission.",
        [
          {
            field: "idempotency_token",
            message: "Token already used for a different submission.",
          },
        ],
      );
    }
  }

  /**
   * Late-penalty hook (FR-149, Step 7): inside the same submission
   * transaction, after version creation and before the state move.
   * Every late submission records a penalty row — disabled or
   * unconfigured scopes record 0.0000 (advisory zero, decision 17);
   * on-time submissions record none. Grace affects penalty only,
   * never the deadline-exact lateness stored on the version
   * (decision 16).
   */
  private async calculateLatePenaltyHook(
    tx: Tx,
    input: {
      institutionId: string;
      programmeId: string;
      academicSessionId: string;
      projectId: string;
      submissionVersionId: string;
      isLate: boolean;
      lateDurationMinutes: number;
      lateDurationDaysCeil: number;
    },
  ): Promise<void> {
    await recordLatePenaltyInTransaction(tx, input);
  }

  async submitSubmission(
    command: SubmitSubmissionCommand,
  ): Promise<SubmissionVersionWire> {
    assertCommandTenant(command);
    const token = uploadIdempotencyTokenSchema.parse(command.idempotencyToken);

    // Preflight: authorize and gate before any bytes are stored. An
    // idempotent replay skips the state/session gates (it writes
    // nothing) but never the relationship/BR-08 checks.
    const preflight = await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(
          tx,
          command,
          command.projectId,
          command.milestoneId,
        );
        assertFormalSubmitter(context.access);
        const existing = await this.findVersionByToken(tx, token);
        if (existing !== null) {
          this.assertTokenMatchesVersion(command, existing);
          return { context, isReplay: true };
        }
        await this.assertSubmittable(tx, command, context);
        return { context, isReplay: false };
      },
    );

    const prepared = await this.documentService.prepareDocumentUpload({
      institutionId: command.institutionId,
      projectId: command.projectId,
      filePath: command.filePath,
      originalName: command.originalName,
      permittedExtensions: preflight.context.milestone
        .permitted_extensions as AllowedFileExtension[],
    });

    try {
      const result = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx): Promise<{ wire: SubmissionVersionWire; replay: boolean }> => {
          // Serialize version numbering/state transitions per institution;
          // concurrent submissions for one milestone yield exactly one.
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const context = await this.loadContext(
            tx,
            command,
            command.projectId,
            command.milestoneId,
          );
          assertFormalSubmitter(context.access);

          const existing = await this.findVersionByToken(tx, token);
          if (existing !== null) {
            this.assertTokenMatchesVersion(command, existing);
            // Verify the retry carries the same bytes/category; a
            // different file under the same token is a conflict.
            const stored = await this.documentService.recordPreparedDocument(
              tx,
              {
                institutionId: command.institutionId,
                actor: command.actor,
                access: context.access,
                documentCategory: this.categoryFor(context),
                idempotencyToken: token,
                isImmutableFormalVersion: true,
                prepared,
              },
            );
            if (stored.id !== existing.storage_object_id) {
              throw new AppError(
                ERROR_CODES.VALIDATION_ERROR,
                "This idempotency token was already used for a different submission.",
                [
                  {
                    field: "idempotency_token",
                    message: "Token already used for a different submission.",
                  },
                ],
              );
            }
            const wire = await this.serializeVersion(tx, context, existing, {
              metadataOnly: false,
              idempotentReplay: true,
            });
            return { wire, replay: true };
          }

          await this.assertSubmittable(tx, command, context);
          const state = context.state;
          if (state === null) {
            throw new AppError(
              ERROR_CODES.MILESTONE_LOCKED,
              "This milestone is locked and cannot accept a formal submission yet (FR-090).",
            );
          }

          const stored = await this.documentService.recordPreparedDocument(
            tx,
            {
              institutionId: command.institutionId,
              actor: command.actor,
              access: context.access,
              documentCategory: this.categoryFor(context),
              idempotencyToken: token,
              isImmutableFormalVersion: true,
              prepared,
            },
          );
          if (stored.idempotent_replay) {
            // Token already recorded a document that is not a formal
            // version of this milestone: never alias it (DAT-05).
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

          const latest = await tx.submission_versions.findFirst({
            where: {
              institution_id: command.institutionId,
              project_id: command.projectId,
              milestone_id: command.milestoneId,
            },
            orderBy: { version_number: "desc" },
            select: { id: true, version_number: true },
          });
          const serverReceiptUtc = new Date();
          const lateness = calculateLateness(
            serverReceiptUtc,
            state.effective_deadline_utc,
          );
          const version = await tx.submission_versions.create({
            data: {
              institution_id: command.institutionId,
              project_id: command.projectId,
              milestone_id: command.milestoneId,
              project_milestone_state_id: state.id,
              version_number: (latest?.version_number ?? 0) + 1,
              parent_version_id: latest?.id ?? null,
              storage_object_id: stored.id,
              submitted_by_user_id: command.actor.userId,
              submission_notes: command.body.submission_notes ?? null,
              revision_summary_note: command.body.revision_summary ?? null,
              server_receipt_at: serverReceiptUtc,
              effective_deadline_at_receipt: state.effective_deadline_utc,
              is_late: lateness.isLate,
              late_duration_minutes: lateness.lateDurationMinutes,
              late_duration_days_ceil: lateness.lateDurationDaysCeil,
              idempotency_upload_token: token,
            },
            select: VERSION_SELECT,
          });

          await this.calculateLatePenaltyHook(tx, {
            institutionId: command.institutionId,
            programmeId: context.access.project.programmeId,
            academicSessionId: context.access.project.academicSessionId,
            projectId: command.projectId,
            submissionVersionId: version.id,
            isLate: lateness.isLate,
            lateDurationMinutes: lateness.lateDurationMinutes,
            lateDurationDaysCeil: lateness.lateDurationDaysCeil,
          });

          await tx.project_milestone_states.update({
            where: { id: state.id },
            data: {
              progress_state:
                ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW,
              latest_version_number: version.version_number,
              is_overdue: false,
              overdue_detected_at: null,
              updated_at: serverReceiptUtc,
            },
          });

          // Decision 11: formal final submission moves the lifecycle;
          // approval (Step 4) leaves it at FINAL_SUBMITTED.
          if (
            context.milestone.milestone_type ===
              MilestoneType.FINAL_SUBMISSION &&
            (context.lifecycleStatus ===
              ProjectLifecycleStatus.ACTIVE_SUPERVISION ||
              context.lifecycleStatus === ProjectLifecycleStatus.TOPIC_PROPOSAL)
          ) {
            await tx.projects.update({
              where: { id: command.projectId },
              data: {
                lifecycle_status: ProjectLifecycleStatus.FINAL_SUBMITTED,
                updated_at: serverReceiptUtc,
              },
            });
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
              actionCode: AUDIT_ACTIONS.SUBMISSION_VERSION_CREATED,
              targetEntityType: "submission_version",
              targetEntityId: version.id,
              previousState: {
                progress_state: state.progress_state,
                latest_version_number: state.latest_version_number,
              },
              resultingState: {
                milestone_id: command.milestoneId,
                version_number: version.version_number,
                parent_version_id: version.parent_version_id,
                storage_object_id: stored.id,
                progress_state:
                  ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW,
                is_late: lateness.isLate,
                ...(command.promotedFrom !== undefined
                  ? {
                      promoted_from_shared_document_id:
                        command.promotedFrom.sharedDocumentId,
                      promoted_from_shared_document_revision_id:
                        command.promotedFrom.sharedDocumentRevisionId,
                      promoted_from_shared_document_revision_number:
                        command.promotedFrom.sharedDocumentRevisionNumber,
                    }
                  : {}),
                late_duration_minutes: lateness.lateDurationMinutes,
                late_duration_days_ceil: lateness.lateDurationDaysCeil,
              },
              isConfidentialAcademicPayload: true,
            },
          );

          await this.notifySupervisor(tx, command, context, version);

          const wire = await this.serializeVersion(tx, context, version, {
            metadataOnly: false,
            idempotentReplay: false,
            progressStateOverride:
              ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW,
          });
          return { wire, replay: false };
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

  async listSubmissionVersions(
    command: ListSubmissionVersionsCommand,
  ): Promise<ListSubmissionVersionsResult> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(
          tx,
          command,
          command.projectId,
          command.milestoneId,
        );
        const metadataOnly =
          context.access.relationship === "COORDINATOR_OF_SCOPE";
        const rows = await tx.submission_versions.findMany({
          where: {
            institution_id: command.institutionId,
            project_id: command.projectId,
            milestone_id: command.milestoneId,
            ...(command.query.cursor !== undefined
              ? { version_number: { gt: command.query.cursor } }
              : {}),
          },
          orderBy: { version_number: "asc" },
          take: command.query.limit + 1,
          select: VERSION_SELECT,
        });
        const page = rows.slice(0, command.query.limit);
        const items: SubmissionVersionWire[] = [];
        for (const row of page) {
          items.push(
            await this.serializeVersion(tx, context, row, {
              metadataOnly,
              idempotentReplay: false,
            }),
          );
        }
        const effectiveDeadlineUtc =
          context.state?.effective_deadline_utc ??
          context.milestone.programme_deadline_utc;
        return {
          project_id: command.projectId,
          milestone_id: command.milestoneId,
          milestone_title: context.milestone.title,
          milestone_sequence_number: context.milestone.sequence_number,
          milestone_type: context.milestone.milestone_type as MilestoneType,
          progress_state: (context.state?.progress_state ??
            ProjectMilestoneState.LOCKED) as ProjectMilestoneState,
          effective_deadline_utc: effectiveDeadlineUtc.toISOString(),
          institution_timezone: context.institutionTimezone,
          deadline_display: formatDeadlineDisplay(
            effectiveDeadlineUtc,
            context.institutionTimezone,
          ),
          metadata_only: metadataOnly,
          items,
          next_cursor:
            rows.length > command.query.limit
              ? (page[page.length - 1]?.version_number ?? null)
              : null,
        };
      },
    );
  }

  private categoryFor(context: MilestoneContext): DocumentCategory {
    return context.milestone.milestone_type === MilestoneType.FINAL_SUBMISSION
      ? DocumentCategory.FINAL_PROJECT_SUBMISSION
      : DocumentCategory.MILESTONE_SUBMISSION;
  }

  private async notifySupervisor(
    tx: Tx,
    command: SubmitSubmissionCommand,
    context: MilestoneContext,
    version: VersionRow,
  ): Promise<void> {
    const assignment = await tx.project_supervision_history.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: command.projectId,
        assignment_status: "ACTIVE",
      },
      select: { supervisor_user_id: true },
    });
    if (assignment === null) {
      return;
    }
    const [supervisor, institution, programme, session] = await Promise.all([
      tx.users.findFirst({
        where: {
          id: assignment.supervisor_user_id,
          institution_id: command.institutionId,
        },
        select: { email: true, full_name: true },
      }),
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
    if (
      supervisor === null ||
      institution === null ||
      programme === null ||
      session === null
    ) {
      return;
    }
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: command.institutionId,
        event_type: SUBMISSION_RECEIVED_NOTIFICATION_EVENT,
        aggregate_type: "submission_version",
        aggregate_id: version.id,
        payload_jsonb: {
          institution_id: command.institutionId,
          institution_name: institution.name,
          email: supervisor.email,
          full_name: supervisor.full_name,
          programme_name: programme.name,
          programme_code: programme.code,
          academic_session_label: session.session_label,
          deep_link_path: `/projects/${command.projectId}/workspace`,
          project_id: command.projectId,
          milestone_title: context.milestone.title,
          version_number: version.version_number,
          is_late: version.is_late,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }

  private async serializeVersion(
    tx: Tx,
    context: MilestoneContext,
    row: VersionRow,
    options: {
      metadataOnly: boolean;
      idempotentReplay: boolean;
      progressStateOverride?: ProjectMilestoneState;
    },
  ): Promise<SubmissionVersionWire> {
    const [storageObject, submitter, penalty] = await Promise.all([
      tx.storage_objects.findFirst({
        where: {
          id: row.storage_object_id,
          institution_id: context.access.project.institutionId,
        },
        select: {
          sanitized_file_name: true,
          validated_extension: true,
          file_size_bytes: true,
        },
      }),
      tx.users.findFirst({
        where: {
          id: row.submitted_by_user_id,
          institution_id: context.access.project.institutionId,
        },
        select: { full_name: true },
      }),
      tx.project_late_penalties.findFirst({
        where: {
          institution_id: context.access.project.institutionId,
          submission_version_id: row.id,
        },
        select: {
          id: true,
          calculated_penalty_marks: true,
          overridden_penalty_marks: true,
          effective_penalty_marks: true,
          is_overridden: true,
        },
      }),
    ]);
    const metadataOnly = options.metadataOnly;
    return {
      id: row.id,
      project_id: row.project_id,
      milestone_id: row.milestone_id,
      milestone_title: context.milestone.title,
      milestone_sequence_number: context.milestone.sequence_number,
      milestone_type: context.milestone.milestone_type as MilestoneType,
      version_number: row.version_number,
      parent_version_id: row.parent_version_id,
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
      submitted_by_user_id: row.submitted_by_user_id,
      submitted_by_full_name: submitter?.full_name ?? null,
      submission_notes: metadataOnly ? null : row.submission_notes,
      revision_summary: metadataOnly ? null : row.revision_summary_note,
      server_receipt_utc: row.server_receipt_at.toISOString(),
      effective_deadline_utc: row.effective_deadline_at_receipt.toISOString(),
      institution_timezone: context.institutionTimezone,
      deadline_display: formatDeadlineDisplay(
        row.effective_deadline_at_receipt,
        context.institutionTimezone,
      ),
      is_late: row.is_late,
      late_duration_minutes: row.late_duration_minutes,
      late_duration_days_ceil: row.late_duration_days_ceil,
      review_decision: row.review_decision as SubmissionVersionWire["review_decision"],
      reviewed_by_supervisor_id: row.reviewed_by_supervisor_id,
      reviewed_at_utc: row.reviewed_at?.toISOString() ?? null,
      progress_state: (options.progressStateOverride ??
        context.state?.progress_state ??
        ProjectMilestoneState.LOCKED) as ProjectMilestoneState,
      late_penalty:
        penalty === null
          ? null
          : {
              id: penalty.id,
              calculated_penalty_marks:
                penalty.calculated_penalty_marks.toFixed(4),
              overridden_penalty_marks:
                penalty.overridden_penalty_marks?.toFixed(4) ?? null,
              effective_penalty_marks:
                penalty.effective_penalty_marks.toFixed(4),
              is_overridden: penalty.is_overridden,
              override_status: deriveOverrideStatus(penalty),
            },
      idempotent_replay: options.idempotentReplay,
    };
  }
}
