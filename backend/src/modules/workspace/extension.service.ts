import {
  AcademicSessionStatus,
  DEADLINE_REMINDER_THRESHOLDS_HOURS,
  DocumentCategory,
  ExtensionRequestStatus,
  ProjectLifecycleStatus,
  ProjectMilestoneState,
  ResultApprovalStatus,
  RoleCode,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import {
  EXTENSION_DECISION_NOTIFICATION_EVENT,
  EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT,
  EXTENSION_REQUESTED_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import {
  assertCoordinatorCommand,
  loadCoordinatorScope,
} from "../coordinator/coordinator-scope.js";
import type {
  CoordinatorScope,
  ProjectAccess,
} from "../coordinator/coordinator.types.js";
import { deriveIsOverdue } from "../coordinator/milestone-state.js";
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
  CoordinatorDecisionCommand,
  CreateExtensionCommand,
  ExtensionRequestWire,
  GetExtensionCommand,
  ListCoordinatorExtensionsCommand,
  ListCoordinatorExtensionsResult,
  ListExtensionsCommand,
  ListExtensionsResult,
  SupervisorRecommendationCommand,
} from "./extension.types.js";
import type {
  PreparedDocumentUpload,
  WorkspaceCommandBase,
} from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Deadline extensions (F-42, FR-140–FR-144, BR-15), Slice 5 Step 6.
 *
 * Two-tier chain enforced by status: a student (owner or any active
 * group member — decision 14, BR-08 does not apply) requests for one
 * milestone with a justification and optional supporting evidence
 * through the Step 0 pipeline; the assigned supervisor recommends
 * (optional adjusted date) or declines, comments mandatory either
 * way (FR-142); the coordinator of scope approves or rejects
 * (FR-143) and cannot approve without a recommendation (AC-F42-02 —
 * pending/declined requests conflict). One open request per
 * project+milestone (decision 15); decided requests are immutable
 * history and a fresh request may follow (FR-144).
 *
 * Approval moves the state's effective deadline in the same
 * transaction, re-evaluates overdue (an unsubmitted overdue clears;
 * a version already recorded late stays late — FR-139/FR-143), and
 * reschedules `scheduled_deadline_jobs` for Step 8's worker (old
 * SCHEDULED rows superseded, reminder/overdue rows for the new
 * deadline materialised). Approved states are protected from
 * programme-deadline propagation (Step 1, FR-096).
 *
 * Coordinator visibility is metadata-only (decision 6: reason and
 * comments null) except evidence download, which the coordinator
 * must judge; IA/PA are PEP-denied and have no relationship;
 * former supervisors are revoked via ACTIVE history. Audit and
 * outbox carry IDs/status/dates only — reason and comment text
 * never enter either (FR-248). Writes require an ACTIVE session
 * (decision 20); reads stay open in CLOSED.
 */

const STUDENTS = [
  "OWNER_STUDENT",
  "GROUP_MEMBER",
  "DESIGNATED_SUBMITTER",
] as const;

const OPEN_STATUSES: readonly ExtensionRequestStatus[] = [
  ExtensionRequestStatus.PENDING_SUPERVISOR_RECOMMENDATION,
  ExtensionRequestStatus.RECOMMENDED_PENDING_COORDINATOR,
];

interface ExtensionRow {
  id: string;
  project_id: string;
  milestone_id: string;
  original_effective_deadline_utc: Date;
  requested_new_deadline_utc: Date;
  student_reason: string;
  supporting_evidence_object_id: string | null;
  requested_by_user_id: string;
  requested_at: Date;
  status: string;
  supervisor_user_id: string | null;
  supervisor_recommended_deadline_utc: Date | null;
  supervisor_comments: string | null;
  supervisor_decided_at: Date | null;
  coordinator_user_id: string | null;
  approved_extended_deadline_utc: Date | null;
  coordinator_comments: string | null;
  coordinator_decided_at: Date | null;
}

const EXTENSION_SELECT = {
  id: true,
  project_id: true,
  milestone_id: true,
  original_effective_deadline_utc: true,
  requested_new_deadline_utc: true,
  student_reason: true,
  supporting_evidence_object_id: true,
  requested_by_user_id: true,
  requested_at: true,
  status: true,
  supervisor_user_id: true,
  supervisor_recommended_deadline_utc: true,
  supervisor_comments: true,
  supervisor_decided_at: true,
  coordinator_user_id: true,
  approved_extended_deadline_utc: true,
  coordinator_comments: true,
  coordinator_decided_at: true,
} as const;

interface ProjectContext {
  access: ProjectAccess;
  resultsPublished: boolean;
  timezone: string;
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

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function stateConflict(message: string): AppError {
  return new AppError(ERROR_CODES.EXTENSION_REQUEST_STATE_CONFLICT, message);
}

export class ExtensionService {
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
  ): Promise<ProjectContext> {
    const access = await this.resolveAccess(tx, command, projectId);
    const [project, institution] = await Promise.all([
      tx.projects.findFirst({
        where: { id: projectId, institution_id: command.institutionId },
        select: {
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
    if (project === null) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
    }
    return {
      access,
      resultsPublished:
        project.published_at !== null ||
        project.result_approval_status === ResultApprovalStatus.PUBLISHED ||
        project.lifecycle_status ===
          ProjectLifecycleStatus.RESULTS_PUBLISHED ||
        project.lifecycle_status === ProjectLifecycleStatus.COMPLETED,
      timezone: institution?.timezone_iana ?? "Africa/Lagos",
    };
  }

  /** ACTIVE-session write gate (decision 20, FR-145). */
  private assertWriteOpen(context: ProjectContext): void {
    assertProjectWritable(context.access);
    if (
      context.access.project.academicSessionStatus !==
      AcademicSessionStatus.ACTIVE
    ) {
      throw new AppError(
        ERROR_CODES.MILESTONE_LOCKED,
        "Extension requests open only while the academic session is ACTIVE (decision 20).",
      );
    }
    if (context.resultsPublished) {
      throw new AppError(
        ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
        "Results are published for this project; extensions are locked (FR-145).",
      );
    }
  }

  private async loadMilestoneState(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: ProjectContext,
    milestoneId: string,
  ): Promise<{
    milestone: { id: string; title: string; sequence_number: number };
    state: {
      id: string;
      progress_state: string;
      effective_deadline_utc: Date;
      is_overdue: boolean;
      overdue_detected_at: Date | null;
    };
  }> {
    const milestone = await tx.programme_milestones.findFirst({
      where: {
        id: milestoneId,
        institution_id: command.institutionId,
        programme_id: context.access.project.programmeId,
        academic_session_id: context.access.project.academicSessionId,
      },
      select: { id: true, title: true, sequence_number: true },
    });
    if (milestone === null) {
      // Cross-scope milestone ids are indistinguishable 404s.
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Milestone not found.",
      );
    }
    const state = await tx.project_milestone_states.findFirst({
      where: {
        institution_id: command.institutionId,
        project_id: context.access.project.id,
        milestone_id: milestoneId,
      },
      select: {
        id: true,
        progress_state: true,
        effective_deadline_utc: true,
        is_overdue: true,
        overdue_detected_at: true,
      },
    });
    if (state === null) {
      throw new AppError(
        ERROR_CODES.MILESTONE_LOCKED,
        "This milestone is not yet open for this project.",
      );
    }
    return { milestone, state };
  }

  private assertFutureDeadline(
    field: string,
    deadline: Date,
    effectiveDeadline: Date,
    now: Date,
  ): void {
    if (deadline.getTime() <= effectiveDeadline.getTime()) {
      throw validationError(
        field,
        "The requested deadline must be after the current effective deadline (AC-F42-03).",
      );
    }
    if (deadline.getTime() <= now.getTime()) {
      throw validationError(
        field,
        "The requested deadline must be in the future.",
      );
    }
  }

  /**
   * `POST /projects/{project_id}/extensions` (FR-140/FR-141): owner
   * or any active group member; optional evidence via Step 0.
   */
  async createExtension(
    command: CreateExtensionCommand,
  ): Promise<ExtensionRequestWire> {
    assertCommandTenant(command);
    const requested = new Date(command.body.requested_new_deadline_utc);

    // Authorize + validate before any evidence bytes are stored.
    await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(tx, command, command.projectId);
        assertProjectRelationship(context.access, STUDENTS);
        this.assertWriteOpen(context);
        const { state } = await this.loadMilestoneState(
          tx,
          command,
          context,
          command.body.milestone_id,
        );
        this.assertRequestable(state.progress_state);
        this.assertFutureDeadline(
          "requested_new_deadline_utc",
          requested,
          state.effective_deadline_utc,
          new Date(),
        );
      },
    );

    let prepared: PreparedDocumentUpload | null = null;
    if (command.evidence !== undefined) {
      prepared = await this.documentService.prepareDocumentUpload({
        institutionId: command.institutionId,
        projectId: command.projectId,
        filePath: command.evidence.filePath,
        originalName: command.evidence.originalName,
      });
    }

    try {
      const result = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const context = await this.loadContext(
            tx,
            command,
            command.projectId,
          );
          assertProjectRelationship(context.access, STUDENTS);
          this.assertWriteOpen(context);
          const { milestone, state } = await this.loadMilestoneState(
            tx,
            command,
            context,
            command.body.milestone_id,
          );
          this.assertRequestable(state.progress_state);
          this.assertFutureDeadline(
            "requested_new_deadline_utc",
            requested,
            state.effective_deadline_utc,
            new Date(),
          );

          let evidenceObjectId: string | null = null;
          if (prepared !== null && command.evidence !== undefined) {
            const recorded =
              await this.documentService.recordPreparedDocument(tx, {
                institutionId: command.institutionId,
                actor: command.actor,
                access: context.access,
                documentCategory: DocumentCategory.EXTENSION_EVIDENCE,
                idempotencyToken: command.evidence.idempotencyToken,
                prepared,
              });
            evidenceObjectId = recorded.id;
            if (recorded.idempotent_replay) {
              const existing = await tx.deadline_extension_requests.findFirst(
                {
                  where: {
                    institution_id: command.institutionId,
                    supporting_evidence_object_id: recorded.id,
                  },
                  select: EXTENSION_SELECT,
                },
              );
              if (existing !== null) {
                if (
                  existing.project_id !== command.projectId ||
                  existing.milestone_id !== command.body.milestone_id ||
                  existing.requested_by_user_id !== command.actor.userId
                ) {
                  throw validationError(
                    "idempotency_token",
                    "Token already used for a different extension request.",
                  );
                }
                return {
                  wire: await this.toWire(tx, command, context, existing, {
                    metadataOnly: false,
                    idempotentReplay: true,
                  }),
                  replay: true,
                };
              }
            }
          }

          const open = await tx.deadline_extension_requests.findFirst({
            where: {
              institution_id: command.institutionId,
              project_id: command.projectId,
              milestone_id: command.body.milestone_id,
              status: { in: [...OPEN_STATUSES] },
            },
            select: { id: true },
          });
          if (open !== null) {
            throw stateConflict(
              "An open extension request already exists for this milestone (decision 15).",
            );
          }

          const assignment = await tx.project_supervision_history.findFirst({
            where: {
              institution_id: command.institutionId,
              project_id: command.projectId,
              assignment_status: "ACTIVE",
            },
            select: { supervisor_user_id: true },
          });

          const created = await tx.deadline_extension_requests.create({
            data: {
              institution_id: command.institutionId,
              programme_id: context.access.project.programmeId,
              academic_session_id: context.access.project.academicSessionId,
              project_id: command.projectId,
              milestone_id: command.body.milestone_id,
              original_effective_deadline_utc: state.effective_deadline_utc,
              requested_new_deadline_utc: requested,
              student_reason: command.body.student_reason,
              supporting_evidence_object_id: evidenceObjectId,
              requested_by_user_id: command.actor.userId,
              status:
                ExtensionRequestStatus.PENDING_SUPERVISOR_RECOMMENDATION,
              supervisor_user_id: assignment?.supervisor_user_id ?? null,
            },
            select: EXTENSION_SELECT,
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
              actionCode: AUDIT_ACTIONS.EXTENSION_REQUESTED,
              targetEntityType: "deadline_extension_request",
              targetEntityId: created.id,
              resultingState: {
                milestone_id: created.milestone_id,
                status: created.status,
                original_effective_deadline_utc:
                  created.original_effective_deadline_utc.toISOString(),
                requested_new_deadline_utc:
                  created.requested_new_deadline_utc.toISOString(),
                has_supporting_evidence: evidenceObjectId !== null,
              },
              isConfidentialAcademicPayload: true,
            },
          );

          if (assignment !== null) {
            await this.notifyUsers(tx, command, context, milestone.title, {
              eventType: EXTENSION_REQUESTED_NOTIFICATION_EVENT,
              aggregateId: created.id,
              userIds: [assignment.supervisor_user_id],
              extra: {
                requested_new_deadline_utc: requested.toISOString(),
              },
            });
          }

          return {
            wire: await this.toWire(tx, command, context, created, {
              metadataOnly: false,
              idempotentReplay: false,
            }),
            replay: false,
          };
        },
      );
      if (result.replay && prepared !== null) {
        await this.documentService.discardPreparedDocument(prepared);
      }
      return result.wire;
    } catch (error) {
      if (prepared !== null) {
        await this.documentService.discardPreparedDocument(prepared);
      }
      throw error;
    }
  }

  private assertRequestable(progressState: string): void {
    if (progressState === ProjectMilestoneState.APPROVED) {
      throw new AppError(
        ERROR_CODES.MILESTONE_ALREADY_APPROVED,
        "This milestone is already approved; no extension can be requested (FR-106).",
      );
    }
  }

  /** `GET /projects/{project_id}/extensions` (FR-144 tracking). */
  async listExtensions(
    command: ListExtensionsCommand,
  ): Promise<ListExtensionsResult> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(tx, command, command.projectId);
        const metadataOnly =
          context.access.relationship === "COORDINATOR_OF_SCOPE";
        const statuses =
          command.query.status === "ALL"
            ? undefined
            : command.query.status === "OPEN"
              ? [...OPEN_STATUSES]
              : [command.query.status as ExtensionRequestStatus];
        const rows = await tx.deadline_extension_requests.findMany({
          where: {
            institution_id: command.institutionId,
            project_id: command.projectId,
            ...(statuses !== undefined ? { status: { in: statuses } } : {}),
            ...(command.query.milestone_id !== undefined
              ? { milestone_id: command.query.milestone_id }
              : {}),
          },
          select: EXTENSION_SELECT,
          orderBy: [{ requested_at: "desc" }, { id: "desc" }],
        });
        const offset = command.query.cursor ?? 0;
        const page = rows.slice(offset, offset + command.query.limit);
        const items: ExtensionRequestWire[] = [];
        for (const row of page) {
          items.push(
            await this.toWire(tx, command, context, row, {
              metadataOnly,
              idempotentReplay: false,
            }),
          );
        }
        return {
          project_id: command.projectId,
          metadata_only: metadataOnly,
          items,
          next_cursor:
            offset + page.length < rows.length ? offset + page.length : null,
        };
      },
    );
  }

  /** `GET /projects/{project_id}/extensions/{extension_id}`. */
  async getExtension(
    command: GetExtensionCommand,
  ): Promise<ExtensionRequestWire> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const context = await this.loadContext(tx, command, command.projectId);
        const row = await this.loadExtension(
          tx,
          command,
          command.projectId,
          command.extensionId,
        );
        return this.toWire(tx, command, context, row, {
          metadataOnly:
            context.access.relationship === "COORDINATOR_OF_SCOPE",
          idempotentReplay: false,
        });
      },
    );
  }

  /**
   * `POST /projects/{project_id}/extensions/{id}/supervisor-recommendation`
   * (FR-142): assigned supervisor only, mandatory comments.
   */
  async supervisorRecommendation(
    command: SupervisorRecommendationCommand,
  ): Promise<ExtensionRequestWire> {
    assertCommandTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const context = await this.loadContext(tx, command, command.projectId);
        assertProjectRelationship(context.access, ["ASSIGNED_SUPERVISOR"]);
        this.assertWriteOpen(context);
        const row = await this.loadExtension(
          tx,
          command,
          command.projectId,
          command.extensionId,
        );
        if (
          row.status !==
          ExtensionRequestStatus.PENDING_SUPERVISOR_RECOMMENDATION
        ) {
          throw stateConflict(
            "Only a request pending supervisor recommendation can be recommended or declined (FR-142).",
          );
        }
        const { milestone, state } = await this.loadMilestoneState(
          tx,
          command,
          context,
          row.milestone_id,
        );
        const now = new Date();
        let recommendedDeadline: Date | null = null;
        if (command.body.recommendation === "RECOMMEND") {
          recommendedDeadline =
            command.body.recommended_deadline_utc !== undefined
              ? new Date(command.body.recommended_deadline_utc)
              : row.requested_new_deadline_utc;
          this.assertFutureDeadline(
            "recommended_deadline_utc",
            recommendedDeadline,
            state.effective_deadline_utc,
            now,
          );
        }
        const nextStatus =
          command.body.recommendation === "RECOMMEND"
            ? ExtensionRequestStatus.RECOMMENDED_PENDING_COORDINATOR
            : ExtensionRequestStatus.DECLINED_BY_SUPERVISOR;
        const updated = await tx.deadline_extension_requests.update({
          where: { id: row.id },
          data: {
            status: nextStatus,
            supervisor_user_id: command.actor.userId,
            supervisor_recommended_deadline_utc: recommendedDeadline,
            supervisor_comments: command.body.supervisor_comments,
            supervisor_decided_at: now,
          },
          select: EXTENSION_SELECT,
        });

        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: command.institutionId,
          programmeId: context.access.project.programmeId,
          academicSessionId: context.access.project.academicSessionId,
          projectId: command.projectId,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.EXTENSION_RECOMMENDED,
          targetEntityType: "deadline_extension_request",
          targetEntityId: row.id,
          previousState: { status: row.status },
          resultingState: {
            status: nextStatus,
            recommendation: command.body.recommendation,
            supervisor_recommended_deadline_utc:
              recommendedDeadline?.toISOString() ?? null,
          },
          isConfidentialAcademicPayload: true,
        });

        if (command.body.recommendation === "RECOMMEND") {
          const appointments = await tx.coordinator_appointments.findMany({
            where: {
              institution_id: command.institutionId,
              programme_id: context.access.project.programmeId,
              academic_session_id: context.access.project.academicSessionId,
              status: "ACTIVE",
            },
            select: { user_id: true },
          });
          await this.notifyUsers(tx, command, context, milestone.title, {
            eventType: EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT,
            aggregateId: row.id,
            userIds: [...new Set(appointments.map((a) => a.user_id))],
            extra: { recommendation: "RECOMMENDED" },
          });
        } else {
          await this.notifyStudents(tx, command, context, milestone.title, {
            eventType: EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT,
            aggregateId: row.id,
            extra: { recommendation: "DECLINED" },
          });
        }

        return this.toWire(tx, command, context, updated, {
          metadataOnly: false,
          idempotentReplay: false,
        });
      },
    );
  }

  /** `GET /coordinator/extensions` — pending queue for the scope. */
  async listCoordinatorExtensions(
    command: ListCoordinatorExtensionsCommand,
  ): Promise<ListCoordinatorExtensionsResult> {
    assertCommandTenant(command);
    if (command.appointmentId === null) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Coordinator extension queues require a bound appointment (BR-03).",
      );
    }
    assertCoordinatorCommand({
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      tenantContext: command.tenantContext,
    });
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await loadCoordinatorScope(tx, {
          institutionId: command.institutionId,
          appointmentId: command.appointmentId as string,
          coordinatorUserId: command.actor.userId,
        });
        const statuses =
          command.query.status === "ALL"
            ? undefined
            : command.query.status === "OPEN"
              ? [...OPEN_STATUSES]
              : [command.query.status as ExtensionRequestStatus];
        const rows = await tx.deadline_extension_requests.findMany({
          where: {
            institution_id: command.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            ...(statuses !== undefined ? { status: { in: statuses } } : {}),
          },
          select: EXTENSION_SELECT,
          orderBy: [{ requested_at: "asc" }, { id: "asc" }],
        });
        const offset = command.query.cursor ?? 0;
        const page = rows.slice(offset, offset + command.query.limit);
        const items: ExtensionRequestWire[] = [];
        for (const row of page) {
          const context = await this.loadContext(tx, command, row.project_id);
          items.push(
            await this.toWire(tx, command, context, row, {
              metadataOnly: true,
              idempotentReplay: false,
            }),
          );
        }
        return {
          programme_id: scope.programmeId,
          academic_session_id: scope.academicSessionId,
          metadata_only: true as const,
          items,
          next_cursor:
            offset + page.length < rows.length ? offset + page.length : null,
        };
      },
    );
  }

  /**
   * `POST /coordinator/extensions/{id}/decision` (FR-143): approval
   * requires a supervisor recommendation (AC-F42-02) and moves the
   * effective deadline + reschedules deadline jobs atomically.
   */
  async coordinatorDecision(
    command: CoordinatorDecisionCommand,
  ): Promise<ExtensionRequestWire> {
    assertCommandTenant(command);
    if (command.appointmentId === null) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Coordinator extension decisions require a bound appointment (BR-03).",
      );
    }
    assertCoordinatorCommand({
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      tenantContext: command.tenantContext,
    });
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await loadCoordinatorScope(tx, {
          institutionId: command.institutionId,
          appointmentId: command.appointmentId as string,
          coordinatorUserId: command.actor.userId,
        });
        const row = await tx.deadline_extension_requests.findFirst({
          where: {
            id: command.extensionId,
            institution_id: command.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          select: EXTENSION_SELECT,
        });
        if (row === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Extension request not found.",
          );
        }
        const context = await this.loadContext(tx, command, row.project_id);
        this.assertWriteOpen(context);
        if (
          row.status !==
          ExtensionRequestStatus.RECOMMENDED_PENDING_COORDINATOR
        ) {
          throw stateConflict(
            "The coordinator can only decide a supervisor-recommended extension (BR-15, AC-F42-02).",
          );
        }
        const { milestone, state } = await this.loadMilestoneState(
          tx,
          command,
          context,
          row.milestone_id,
        );
        const now = new Date();
        let approvedDeadline: Date | null = null;
        if (command.body.decision === "APPROVE") {
          approvedDeadline =
            command.body.approved_extended_deadline_utc !== undefined
              ? new Date(command.body.approved_extended_deadline_utc)
              : (row.supervisor_recommended_deadline_utc ??
                row.requested_new_deadline_utc);
          this.assertFutureDeadline(
            "approved_extended_deadline_utc",
            approvedDeadline,
            state.effective_deadline_utc,
            now,
          );
        }
        const nextStatus =
          command.body.decision === "APPROVE"
            ? ExtensionRequestStatus.APPROVED
            : ExtensionRequestStatus.REJECTED_BY_COORDINATOR;
        const previousDeadline = state.effective_deadline_utc;
        const updated = await tx.deadline_extension_requests.update({
          where: { id: row.id },
          data: {
            status: nextStatus,
            coordinator_user_id: command.actor.userId,
            approved_extended_deadline_utc: approvedDeadline,
            coordinator_comments: command.body.coordinator_comments,
            coordinator_decided_at: now,
          },
          select: EXTENSION_SELECT,
        });

        let effectiveDeadline = previousDeadline;
        if (approvedDeadline !== null) {
          effectiveDeadline = approvedDeadline;
          const isOverdue = deriveIsOverdue({
            progressState: state.progress_state,
            effectiveDeadlineUtc: approvedDeadline,
            now,
          });
          await tx.project_milestone_states.update({
            where: { id: state.id },
            data: {
              effective_deadline_utc: approvedDeadline,
              is_overdue: isOverdue,
              overdue_detected_at: isOverdue
                ? (state.overdue_detected_at ?? now)
                : null,
              updated_at: now,
            },
          });
          await this.rescheduleDeadlineJobs(tx, command, {
            projectId: row.project_id,
            milestoneId: row.milestone_id,
            deadline: approvedDeadline,
            now,
          });
        }

        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: command.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          projectId: row.project_id,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.EXTENSION_DECIDED,
          targetEntityType: "deadline_extension_request",
          targetEntityId: row.id,
          previousState: {
            status: row.status,
            effective_deadline_utc: previousDeadline.toISOString(),
          },
          resultingState: {
            status: nextStatus,
            decision: command.body.decision,
            effective_deadline_utc: effectiveDeadline.toISOString(),
          },
          isConfidentialAcademicPayload: true,
        });

        const extra = {
          decision: command.body.decision === "APPROVE" ? "APPROVED" : "REJECTED",
          effective_deadline_utc: effectiveDeadline.toISOString(),
        };
        await this.notifyStudents(tx, command, context, milestone.title, {
          eventType: EXTENSION_DECISION_NOTIFICATION_EVENT,
          aggregateId: row.id,
          extra,
        });
        if (row.supervisor_user_id !== null) {
          await this.notifyUsers(tx, command, context, milestone.title, {
            eventType: EXTENSION_DECISION_NOTIFICATION_EVENT,
            aggregateId: row.id,
            userIds: [row.supervisor_user_id],
            extra,
          });
        }

        return this.toWire(tx, command, context, updated, {
          metadataOnly: true,
          idempotentReplay: false,
        });
      },
    );
  }

  /**
   * Step 8 hook (FR-143/F-79/F-80): supersede pending jobs for the
   * old deadline and materialise reminder (7d/3d/24h, decision 18)
   * + overdue-detection rows for the new one. Past triggers are not
   * scheduled — the worker's catch-up owns thresholds that pass
   * while it is down, not ones already past at approval.
   */
  private async rescheduleDeadlineJobs(
    tx: Tx,
    command: WorkspaceCommandBase,
    input: {
      projectId: string;
      milestoneId: string;
      deadline: Date;
      now: Date;
    },
  ): Promise<void> {
    await tx.scheduled_deadline_jobs.updateMany({
      where: {
        institution_id: command.institutionId,
        project_id: input.projectId,
        milestone_id: input.milestoneId,
        status: "SCHEDULED",
      },
      data: { status: "SUPERSEDED_BY_EXTENSION" },
    });
    const jobs = [
      ...DEADLINE_REMINDER_THRESHOLDS_HOURS.map((hours) => ({
        // DB check: REMINDER_7D / REMINDER_3D / REMINDER_24H.
        jobType:
          hours === 168
            ? "REMINDER_7D"
            : hours === 72
              ? "REMINDER_3D"
              : "REMINDER_24H",
        trigger: new Date(input.deadline.getTime() - hours * 3_600_000),
      })),
      { jobType: "OVERDUE_DETECTION", trigger: input.deadline },
    ].filter((job) => job.trigger.getTime() > input.now.getTime());
    if (jobs.length === 0) return;
    await tx.scheduled_deadline_jobs.createMany({
      data: jobs.map((job) => ({
        institution_id: command.institutionId,
        project_id: input.projectId,
        milestone_id: input.milestoneId,
        effective_deadline_utc: input.deadline,
        job_type: job.jobType,
        scheduled_trigger_utc: job.trigger,
        status: "SCHEDULED",
      })),
      skipDuplicates: true,
    });
    // A re-approved identical deadline reactivates its superseded rows.
    await tx.scheduled_deadline_jobs.updateMany({
      where: {
        institution_id: command.institutionId,
        project_id: input.projectId,
        milestone_id: input.milestoneId,
        effective_deadline_utc: input.deadline,
        status: "SUPERSEDED_BY_EXTENSION",
      },
      data: { status: "SCHEDULED" },
    });
  }

  private async loadExtension(
    tx: Tx,
    command: WorkspaceCommandBase,
    projectId: string,
    extensionId: string,
  ): Promise<ExtensionRow> {
    const row = await tx.deadline_extension_requests.findFirst({
      where: {
        id: extensionId,
        institution_id: command.institutionId,
        project_id: projectId,
      },
      select: EXTENSION_SELECT,
    });
    if (row === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Extension request not found.",
      );
    }
    return row;
  }

  private async toWire(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: ProjectContext,
    row: ExtensionRow,
    options: { metadataOnly: boolean; idempotentReplay: boolean },
  ): Promise<ExtensionRequestWire> {
    const [milestone, state, requester] = await Promise.all([
      tx.programme_milestones.findFirst({
        where: {
          id: row.milestone_id,
          institution_id: command.institutionId,
        },
        select: { title: true, sequence_number: true },
      }),
      tx.project_milestone_states.findFirst({
        where: {
          institution_id: command.institutionId,
          project_id: row.project_id,
          milestone_id: row.milestone_id,
        },
        select: { effective_deadline_utc: true },
      }),
      tx.users.findFirst({
        where: {
          id: row.requested_by_user_id,
          institution_id: command.institutionId,
        },
        select: { full_name: true },
      }),
    ]);
    const hide = options.metadataOnly;
    return {
      id: row.id,
      project_id: row.project_id,
      milestone_id: row.milestone_id,
      milestone_title: milestone?.title ?? "",
      milestone_sequence_number: milestone?.sequence_number ?? 0,
      status: row.status as ExtensionRequestStatus,
      original_effective_deadline_utc:
        row.original_effective_deadline_utc.toISOString(),
      requested_new_deadline_utc: row.requested_new_deadline_utc.toISOString(),
      student_reason: hide ? null : row.student_reason,
      supporting_evidence_object_id: row.supporting_evidence_object_id,
      evidence_download_path:
        row.supporting_evidence_object_id !== null
          ? `/api/v1/documents/${row.supporting_evidence_object_id}/download`
          : null,
      requested_by_user_id: row.requested_by_user_id,
      requested_by_full_name: requester?.full_name ?? null,
      requested_at_utc: row.requested_at.toISOString(),
      supervisor_user_id: row.supervisor_user_id,
      supervisor_recommended_deadline_utc:
        row.supervisor_recommended_deadline_utc?.toISOString() ?? null,
      supervisor_comments: hide ? null : row.supervisor_comments,
      supervisor_decided_at_utc:
        row.supervisor_decided_at?.toISOString() ?? null,
      coordinator_user_id: row.coordinator_user_id,
      approved_extended_deadline_utc:
        row.approved_extended_deadline_utc?.toISOString() ?? null,
      coordinator_comments: hide ? null : row.coordinator_comments,
      coordinator_decided_at_utc:
        row.coordinator_decided_at?.toISOString() ?? null,
      current_effective_deadline_utc: (
        state?.effective_deadline_utc ?? row.original_effective_deadline_utc
      ).toISOString(),
      institution_timezone: context.timezone,
      metadata_only: hide,
      idempotent_replay: options.idempotentReplay,
    };
  }

  private async notificationBase(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: ProjectContext,
    milestoneTitle: string,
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
      milestone_title: milestoneTitle,
    };
  }

  private async notifyUsers(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: ProjectContext,
    milestoneTitle: string,
    input: {
      eventType: string;
      aggregateId: string;
      userIds: string[];
      extra: Record<string, unknown>;
    },
  ): Promise<void> {
    const userIds = [...new Set(input.userIds)];
    if (userIds.length === 0) return;
    const base = await this.notificationBase(
      tx,
      command,
      context,
      milestoneTitle,
    );
    if (base === null) return;
    const users = await tx.users.findMany({
      where: { id: { in: userIds }, institution_id: command.institutionId },
      select: { email: true, full_name: true },
    });
    for (const user of users) {
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: command.institutionId,
          event_type: input.eventType,
          aggregate_type: "deadline_extension_request",
          aggregate_id: input.aggregateId,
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

  private async notifyStudents(
    tx: Tx,
    command: WorkspaceCommandBase,
    context: ProjectContext,
    milestoneTitle: string,
    input: {
      eventType: string;
      aggregateId: string;
      extra: Record<string, unknown>;
    },
  ): Promise<void> {
    const registrations = await tx.student_project_registrations.findMany({
      where: {
        institution_id: command.institutionId,
        project_id: context.access.project.id,
      },
      select: { student_user_id: true },
    });
    await this.notifyUsers(tx, command, context, milestoneTitle, {
      ...input,
      userIds: registrations.map((r) => r.student_user_id),
    });
  }
}
