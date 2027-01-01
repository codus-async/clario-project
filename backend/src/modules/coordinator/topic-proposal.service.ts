import {
  ProjectLifecycleStatus,
  ProjectType,
  RoleCode,
  SupervisorEligibilityStatus,
  TopicProposalStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  Prisma,
  type project_lifecycle_status_enum,
  type topic_proposal_status_enum,
} from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditActionCode,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import {
  TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT,
  TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
  TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { unlockFirstMilestoneOnTopicApproval } from "./milestone-state.js";
import { appendScopedAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorCommand,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type {
  CoordinatorActor,
  CoordinatorScope,
  ProjectAccess,
} from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import {
  assertFormalSubmitter,
  assertProjectRelationship,
  assertProjectWritable,
  loadProjectAccess,
} from "./project-access.js";
import {
  serializeTopicProposal,
  type CoordinatorTopicMonitoringItemWire,
  type TopicProposalRow,
  type TopicProposalWire,
} from "./topic-proposal.serializer.js";
import type {
  DecideTopicProposalCommand,
  DecideTopicProposalResult,
  ListCoordinatorTopicProposalsCommand,
  ListCoordinatorTopicProposalsResult,
  ListTopicProposalsCommand,
  ListTopicProposalsResult,
  RespondTopicAlternativeCommand,
  RespondTopicAlternativeResult,
  SubmitTopicProposalCommand,
  SubmitTopicProposalResult,
} from "./topic-proposal.types.js";

type Tx = Prisma.TransactionClient;

/**
 * F-20 topic proposals and review (REST Modules C/D, FR-063–FR-069),
 * Slice 4 Step 4 — the first confidential academic content.
 *
 * Allocate-first (approved decision 1): proposals attach to the Step 3
 * project shell, before supervisor assignment (BR-04/BR-05 intact).
 * Submission and alternative response are formal submissions: the
 * individual owner or the group's single designated submitter only
 * (BR-08); non-designated members get `BR_08_DESIGNATED_SUBMITTER_ONLY`.
 * Decisions are the assigned supervisor's alone (BR-26 — coordinators
 * monitor read-only and assign supervisors in Step 5). One active
 * proposal per project (decision 9 narrows FR-063), enforced under the
 * per-institution lifecycle lock; revisions chain via
 * `parent_proposal_id` (FR-067). Alternative acceptance creates a revised
 * proposal for final sign-off, never auto-approval (OD-02, decision 8);
 * decline rejects awaiting revision. An exact normalized-title match in
 * scope returns a non-blocking warning (decision 10).
 *
 * Access is by relationship via `loadProjectAccess` (SEC-11/SEC-12);
 * IA/PA are denied by PEP classification and again here (FR-056/BR-25).
 * Writes pass the Step 0 guard (CLOSED read-only, archived programme
 * 409); reads stay open. Every mutation is audited in-transaction with
 * IDs/status/decision only; notifications leave through the outbox,
 * summary + deep link only — topic/feedback content never enters email
 * or audit (FR-248).
 */

const ACTIVE_STATUSES: readonly TopicProposalStatus[] = [
  TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR,
  TopicProposalStatus.UNDER_SUPERVISOR_REVIEW,
  TopicProposalStatus.ALTERNATIVE_SUGGESTED,
];

const PENDING_DECISION_STATUSES: readonly TopicProposalStatus[] = [
  TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR,
  TopicProposalStatus.UNDER_SUPERVISOR_REVIEW,
];

const PROPOSAL_SELECT = {
  id: true,
  project_id: true,
  iteration_number: true,
  parent_proposal_id: true,
  proposed_title: true,
  problem_statement: true,
  objectives: true,
  methodology: true,
  keywords: true,
  submitted_by_user_id: true,
  submitted_at: true,
  status: true,
  reviewed_by_supervisor_id: true,
  reviewed_at: true,
  supervisor_feedback: true,
  alternative_topic_title: true,
  alternative_topic_description: true,
  alternative_topic_rationale: true,
} as const;

interface UserRow {
  id: string;
  full_name: string;
  email: string;
}

interface NotificationContext {
  institutionName: string;
  programmeName: string;
  programmeCode: string;
  academicSessionLabel: string;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function proposalNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Topic proposal not found.",
  );
}

/** Exact-title duplicate normalisation (decision 10): case/whitespace only. */
function normalizeTitle(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

export interface TopicProposalServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class TopicProposalService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: TopicProposalServiceDeps) {
    this.deps = deps.dependencies;
  }

  /**
   * Tenant must be the session's; a coordinator caller must carry the
   * session-bound appointment (BR-01/BR-03), a non-coordinator none.
   */
  private assertProjectCommand(command: {
    institutionId: string;
    tenantContext: {
      institutionId: string | null;
      isPlatformAdmin: boolean;
      coordinatorAppointmentId: string | null;
    };
    actor: CoordinatorActor;
    appointmentId: string | null;
  }): void {
    const appointmentMatches =
      command.actor.activeRole === RoleCode.PROJECT_COORDINATOR
        ? command.appointmentId !== null &&
          command.tenantContext.coordinatorAppointmentId ===
            command.appointmentId
        : command.appointmentId === null;
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      !appointmentMatches
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Topic proposals operate on the session's own tenant and assignment scope only (BR-01, BR-03).",
      );
    }
  }

  /** Resolves per-project access, re-loading coordinator scope first. */
  private async loadAccess(
    tx: Tx,
    command: {
      institutionId: string;
      actor: CoordinatorActor;
      appointmentId: string | null;
      projectId: string;
    },
  ): Promise<ProjectAccess> {
    let coordinatorScope: CoordinatorScope | undefined;
    if (command.actor.activeRole === RoleCode.PROJECT_COORDINATOR) {
      if (command.appointmentId === null) {
        throw new AppError(
          ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
          "Coordinator access requires the session-bound appointment (BR-03).",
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
      projectId: command.projectId,
      userId: command.actor.userId,
      activeRole: command.actor.activeRole,
      ...(coordinatorScope !== undefined ? { coordinatorScope } : {}),
    });
  }

  private async loadUsers(
    tx: Tx,
    institutionId: string,
    userIds: readonly string[],
  ): Promise<Map<string, UserRow>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await tx.users.findMany({
      where: { id: { in: ids }, institution_id: institutionId },
      select: { id: true, full_name: true, email: true },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async notificationContext(
    tx: Tx,
    access: ProjectAccess,
  ): Promise<NotificationContext> {
    const [institution, programme, session] = await Promise.all([
      tx.institutions.findUnique({
        where: { id: access.project.institutionId },
        select: { name: true },
      }),
      tx.programmes.findFirst({
        where: {
          id: access.project.programmeId,
          institution_id: access.project.institutionId,
        },
        select: { name: true, code: true },
      }),
      tx.academic_sessions.findFirst({
        where: {
          id: access.project.academicSessionId,
          institution_id: access.project.institutionId,
        },
        select: { session_label: true },
      }),
    ]);
    if (institution === null || programme === null || session === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Project scope not found.",
      );
    }
    return {
      institutionName: institution.name,
      programmeName: programme.name,
      programmeCode: programme.code,
      academicSessionLabel: session.session_label,
    };
  }

  /** ACTIVE assigned supervisor user id, via supervision history (SEC-12). */
  private async assignedSupervisorUserId(
    tx: Tx,
    access: ProjectAccess,
  ): Promise<string | null> {
    const assignment = await tx.project_supervision_history.findFirst({
      where: {
        institution_id: access.project.institutionId,
        project_id: access.project.id,
        assignment_status: "ACTIVE",
      },
      select: { supervisor_user_id: true },
    });
    return assignment?.supervisor_user_id ?? null;
  }

  /** Student recipients: registrations currently on the project. */
  private async projectStudentUsers(
    tx: Tx,
    access: ProjectAccess,
  ): Promise<UserRow[]> {
    const registrations = await tx.student_project_registrations.findMany({
      where: {
        institution_id: access.project.institutionId,
        project_id: access.project.id,
      },
      select: { student_user_id: true },
    });
    const users = await this.loadUsers(
      tx,
      access.project.institutionId,
      registrations.map((row) => row.student_user_id),
    );
    return [...users.values()];
  }

  /** Outbox notification; summary context + deep link only (FR-248). */
  private async enqueueNotification(
    tx: Tx,
    input: {
      access: ProjectAccess;
      context: NotificationContext;
      eventType: string;
      proposalId: string;
      recipient: UserRow;
      extra: Record<string, string>;
    },
  ): Promise<void> {
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: input.access.project.institutionId,
        event_type: input.eventType,
        aggregate_type: "topic_proposal",
        aggregate_id: input.proposalId,
        payload_jsonb: {
          institution_id: input.access.project.institutionId,
          institution_name: input.context.institutionName,
          email: input.recipient.email,
          full_name: input.recipient.full_name,
          programme_name: input.context.programmeName,
          programme_code: input.context.programmeCode,
          academic_session_label: input.context.academicSessionLabel,
          deep_link_path: `/projects/${input.access.project.id}/topic-proposals`,
          project_id: input.access.project.id,
          ...input.extra,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }

  private async audit(
    tx: Tx,
    input: {
      access: ProjectAccess;
      actor: CoordinatorActor;
      actionCode: AuditActionCode;
      proposalId: string;
      previousState?: Record<string, AuditStateSnapshot>;
      resultingState?: Record<string, AuditStateSnapshot>;
    },
  ): Promise<void> {
    await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
      institutionId: input.access.project.institutionId,
      programmeId: input.access.project.programmeId,
      academicSessionId: input.access.project.academicSessionId,
      projectId: input.access.project.id,
      actor: input.actor,
      actionCode: input.actionCode,
      targetEntityType: "topic_proposals",
      targetEntityId: input.proposalId,
      isConfidentialAcademicPayload: true,
      ...(input.previousState !== undefined
        ? { previousState: input.previousState }
        : {}),
      ...(input.resultingState !== undefined
        ? { resultingState: input.resultingState }
        : {}),
    });
  }

  private async serialize(
    tx: Tx,
    institutionId: string,
    row: TopicProposalRow,
    duplicateTitleWarning: boolean,
  ): Promise<TopicProposalWire> {
    const users = await this.loadUsers(tx, institutionId, [
      row.submitted_by_user_id,
    ]);
    return serializeTopicProposal(row, {
      submittedByFullName:
        users.get(row.submitted_by_user_id)?.full_name ?? "",
      duplicateTitleWarning,
    });
  }

  /** Non-blocking exact-title duplicate check in scope (decision 10). */
  private async duplicateTitleWarning(
    tx: Tx,
    access: ProjectAccess,
    title: string,
  ): Promise<boolean> {
    const candidates = await tx.topic_proposals.findMany({
      where: {
        institution_id: access.project.institutionId,
        programme_id: access.project.programmeId,
        academic_session_id: access.project.academicSessionId,
        project_id: { not: access.project.id },
        status: {
          in: [
            ...ACTIVE_STATUSES,
            TopicProposalStatus.APPROVED,
          ] as topic_proposal_status_enum[],
        },
      },
      select: { proposed_title: true },
    });
    const normalized = normalizeTitle(title);
    return candidates.some(
      (row) => normalizeTitle(row.proposed_title) === normalized,
    );
  }

  private async latestProposal(
    tx: Tx,
    access: ProjectAccess,
  ): Promise<TopicProposalRow | null> {
    return tx.topic_proposals.findFirst({
      where: {
        institution_id: access.project.institutionId,
        project_id: access.project.id,
      },
      orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
      select: PROPOSAL_SELECT,
    });
  }

  private async requireProposal(
    tx: Tx,
    access: ProjectAccess,
    proposalId: string,
  ): Promise<TopicProposalRow> {
    const proposal = await tx.topic_proposals.findFirst({
      where: {
        id: proposalId,
        institution_id: access.project.institutionId,
        project_id: access.project.id,
      },
      select: PROPOSAL_SELECT,
    });
    if (proposal === null) {
      throw proposalNotFound();
    }
    return proposal;
  }

  // -------------------------------------------------------------------------
  // Submission (FR-063/FR-064, AC-F20-01, BR-08)
  // -------------------------------------------------------------------------

  async submitProposal(
    command: SubmitTopicProposalCommand,
  ): Promise<SubmitTopicProposalResult> {
    this.assertProjectCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        // One active proposal per project (decision 9) is service-enforced
        // under the lifecycle lock; concurrent submissions yield exactly one.
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const access = await this.loadAccess(tx, command);
        assertFormalSubmitter(access);
        assertProjectWritable(access);
        if (
          access.project.lifecycleStatus !==
          ProjectLifecycleStatus.TOPIC_PROPOSAL
        ) {
          throw validationError(
            "project_id",
            "This project's topic is already approved; no further topic proposal can be submitted.",
          );
        }

        const latest = await this.latestProposal(tx, access);
        if (
          latest !== null &&
          ACTIVE_STATUSES.includes(latest.status as TopicProposalStatus)
        ) {
          throw validationError(
            "proposed_title",
            "This project already has an active topic proposal; only one active proposal is allowed at a time.",
          );
        }

        // Revision linkage (FR-067): an explicit parent must be the latest
        // rejected proposal; omitted after a rejection, link it implicitly.
        let parentProposalId: string | null = null;
        if (command.body.parent_proposal_id !== undefined) {
          const parent = await this.requireProposal(
            tx,
            access,
            command.body.parent_proposal_id,
          );
          if (
            parent.status !== TopicProposalStatus.REJECTED ||
            latest === null ||
            parent.id !== latest.id
          ) {
            throw validationError(
              "parent_proposal_id",
              "parent_proposal_id must reference this project's latest rejected topic proposal.",
            );
          }
          parentProposalId = parent.id;
        } else if (latest?.status === TopicProposalStatus.REJECTED) {
          parentProposalId = latest.id;
        }

        const supervisorUserId = await this.assignedSupervisorUserId(
          tx,
          access,
        );
        const status =
          supervisorUserId !== null
            ? TopicProposalStatus.UNDER_SUPERVISOR_REVIEW
            : TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR;
        const duplicateWarning = await this.duplicateTitleWarning(
          tx,
          access,
          command.body.proposed_title,
        );

        const proposal = await tx.topic_proposals.create({
          data: {
            institution_id: access.project.institutionId,
            programme_id: access.project.programmeId,
            academic_session_id: access.project.academicSessionId,
            project_id: access.project.id,
            parent_proposal_id: parentProposalId,
            iteration_number: (latest?.iteration_number ?? 0) + 1,
            proposed_title: command.body.proposed_title,
            problem_statement: command.body.problem_statement,
            objectives: command.body.objectives,
            methodology: command.body.methodology,
            keywords: command.body.keywords ?? [],
            submitted_by_user_id: command.actor.userId,
            status: status as topic_proposal_status_enum,
          },
          select: PROPOSAL_SELECT,
        });

        await this.audit(tx, {
          access,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.TOPIC_PROPOSAL_SUBMITTED,
          proposalId: proposal.id,
          resultingState: {
            status,
            iteration_number: proposal.iteration_number,
            parent_proposal_id: parentProposalId,
            duplicate_title_warning: duplicateWarning,
          },
        });

        // FR-064: notify the assigned supervisor, else the coordinator(s)
        // of scope. Summary + deep link only (FR-248).
        const context = await this.notificationContext(tx, access);
        let recipients: UserRow[] = [];
        if (supervisorUserId !== null) {
          const users = await this.loadUsers(tx, access.project.institutionId, [
            supervisorUserId,
          ]);
          recipients = [...users.values()];
        } else {
          const appointments = await tx.coordinator_appointments.findMany({
            where: {
              institution_id: access.project.institutionId,
              programme_id: access.project.programmeId,
              academic_session_id: access.project.academicSessionId,
              status: "ACTIVE",
            },
            select: { user_id: true },
          });
          const users = await this.loadUsers(
            tx,
            access.project.institutionId,
            appointments.map((row) => row.user_id),
          );
          recipients = [...users.values()];
        }
        for (const recipient of recipients) {
          await this.enqueueNotification(tx, {
            access,
            context,
            eventType: TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT,
            proposalId: proposal.id,
            recipient,
            extra: {},
          });
        }

        return this.serialize(
          tx,
          access.project.institutionId,
          proposal,
          duplicateWarning,
        );
      },
    );
  }

  // -------------------------------------------------------------------------
  // History (FR-065)
  // -------------------------------------------------------------------------

  async listProposals(
    command: ListTopicProposalsCommand,
  ): Promise<ListTopicProposalsResult> {
    this.assertProjectCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const access = await this.loadAccess(tx, command);
        const filters: Prisma.topic_proposalsWhereInput[] = [
          {
            institution_id: access.project.institutionId,
            project_id: access.project.id,
          },
        ];
        if (command.query.cursor !== undefined) {
          const cursorRow = await tx.topic_proposals.findFirst({
            where: {
              id: command.query.cursor,
              institution_id: access.project.institutionId,
              project_id: access.project.id,
            },
            select: { iteration_number: true },
          });
          if (cursorRow === null) {
            throw validationError(
              "cursor",
              "cursor does not reference a topic proposal of this project.",
            );
          }
          filters.push({
            iteration_number: { lt: cursorRow.iteration_number },
          });
        }
        const rows = await tx.topic_proposals.findMany({
          where: { AND: filters },
          orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
          take: command.query.limit + 1,
          select: PROPOSAL_SELECT,
        });
        const hasMore = rows.length > command.query.limit;
        const page = hasMore ? rows.slice(0, command.query.limit) : rows;
        const users = await this.loadUsers(
          tx,
          access.project.institutionId,
          page.map((row) => row.submitted_by_user_id),
        );
        const items = page.map((row) =>
          serializeTopicProposal(row, {
            submittedByFullName:
              users.get(row.submitted_by_user_id)?.full_name ?? "",
            duplicateTitleWarning: false,
          }),
        );
        const last = page.at(-1) ?? null;
        return {
          items,
          next_cursor: hasMore && last !== null ? last.id : null,
          has_more: hasMore,
          limit: command.query.limit,
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // Supervisor decision (FR-066, AC-F20-02/03, BR-26)
  // -------------------------------------------------------------------------

  async decideProposal(
    command: DecideTopicProposalCommand,
  ): Promise<DecideTopicProposalResult> {
    this.assertProjectCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const access = await this.loadAccess(tx, command);
        // BR-26: coordinators monitor and assign; only the assigned
        // supervisor decides. Students/members likewise denied here.
        assertProjectRelationship(access, ["ASSIGNED_SUPERVISOR"]);
        assertProjectWritable(access);
        const proposal = await this.requireProposal(
          tx,
          access,
          command.proposalId,
        );
        if (
          !PENDING_DECISION_STATUSES.includes(
            proposal.status as TopicProposalStatus,
          )
        ) {
          throw validationError(
            "decision",
            "This topic proposal is not awaiting a supervisor decision.",
          );
        }

        const { body } = command;
        const reviewedAt = new Date();
        const resultingStatus =
          body.decision === "APPROVE"
            ? TopicProposalStatus.APPROVED
            : body.decision === "REJECT"
              ? TopicProposalStatus.REJECTED
              : TopicProposalStatus.ALTERNATIVE_SUGGESTED;

        const updated = await tx.topic_proposals.update({
          where: { id: proposal.id },
          data: {
            status: resultingStatus as topic_proposal_status_enum,
            reviewed_by_supervisor_id: command.actor.userId,
            reviewed_at: reviewedAt,
            supervisor_feedback: body.supervisor_feedback ?? null,
            alternative_topic_title:
              body.decision === "SUGGEST_ALTERNATIVE"
                ? (body.alternative_topic_title ?? null)
                : null,
            alternative_topic_description:
              body.decision === "SUGGEST_ALTERNATIVE"
                ? (body.alternative_topic_description ?? null)
                : null,
            alternative_topic_rationale:
              body.decision === "SUGGEST_ALTERNATIVE"
                ? (body.alternative_topic_rationale ?? null)
                : null,
          },
          select: PROPOSAL_SELECT,
        });

        if (body.decision === "APPROVE") {
          // Lock the official title, supersede any other pending proposal
          // (FR-066) and unlock supervision (BR-10 milestone unlock is
          // Slice 5). Membership is fixed from here (OD-01, Step 3 guard).
          await tx.topic_proposals.updateMany({
            where: {
              institution_id: access.project.institutionId,
              project_id: access.project.id,
              id: { not: proposal.id },
              status: {
                in: [...ACTIVE_STATUSES] as topic_proposal_status_enum[],
              },
            },
            data: {
              status: TopicProposalStatus.SUPERSEDED as topic_proposal_status_enum,
            },
          });
          await tx.projects.update({
            where: { id: access.project.id },
            data: {
              approved_topic_title: proposal.proposed_title,
              lifecycle_status:
                ProjectLifecycleStatus.ACTIVE_SUPERVISION as project_lifecycle_status_enum,
              updated_at: reviewedAt,
            },
          });
          // Slice 5 Step 1: topic approval unlocks Milestone 1
          // (FR-090/BR-10); materialises any missing states first.
          await unlockFirstMilestoneOnTopicApproval(tx, {
            institutionId: access.project.institutionId,
            programmeId: access.project.programmeId,
            academicSessionId: access.project.academicSessionId,
            projectId: access.project.id,
            now: reviewedAt,
          });
        }

        await this.audit(tx, {
          access,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.TOPIC_PROPOSAL_DECIDED,
          proposalId: proposal.id,
          previousState: { status: proposal.status },
          resultingState: {
            status: resultingStatus,
            decision: body.decision,
          },
        });

        const context = await this.notificationContext(tx, access);
        for (const recipient of await this.projectStudentUsers(tx, access)) {
          await this.enqueueNotification(tx, {
            access,
            context,
            eventType: TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
            proposalId: proposal.id,
            recipient,
            extra: { decision: body.decision },
          });
        }

        return this.serialize(tx, access.project.institutionId, updated, false);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Alternative response (FR-068, OD-02)
  // -------------------------------------------------------------------------

  async respondToAlternative(
    command: RespondTopicAlternativeCommand,
  ): Promise<RespondTopicAlternativeResult> {
    this.assertProjectCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const access = await this.loadAccess(tx, command);
        assertFormalSubmitter(access);
        assertProjectWritable(access);
        const proposal = await this.requireProposal(
          tx,
          access,
          command.proposalId,
        );
        if (proposal.status !== TopicProposalStatus.ALTERNATIVE_SUGGESTED) {
          throw validationError(
            "response",
            "This topic proposal has no suggested alternative awaiting a response.",
          );
        }

        const { body } = command;
        const supervisorUserId =
          (await this.assignedSupervisorUserId(tx, access)) ??
          proposal.reviewed_by_supervisor_id;
        const context = await this.notificationContext(tx, access);
        const notifySupervisor = async (
          proposalId: string,
        ): Promise<void> => {
          if (supervisorUserId === null) {
            return;
          }
          const users = await this.loadUsers(
            tx,
            access.project.institutionId,
            [supervisorUserId],
          );
          for (const recipient of users.values()) {
            await this.enqueueNotification(tx, {
              access,
              context,
              eventType: TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT,
              proposalId,
              recipient,
              extra: { response: body.response },
            });
          }
        };

        if (body.response === "DECLINE") {
          // Decline -> REJECTED awaiting revision (decision 8). Feedback
          // is already on the row: SUGGEST_ALTERNATIVE requires it, which
          // also satisfies the rejection-feedback check constraint.
          const updated = await tx.topic_proposals.update({
            where: { id: proposal.id },
            data: {
              status:
                TopicProposalStatus.REJECTED as topic_proposal_status_enum,
            },
            select: PROPOSAL_SELECT,
          });
          await this.audit(tx, {
            access,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.TOPIC_ALTERNATIVE_RESPONDED,
            proposalId: proposal.id,
            previousState: { status: proposal.status },
            resultingState: {
              status: TopicProposalStatus.REJECTED,
              response: body.response,
            },
          });
          await notifySupervisor(proposal.id);
          return this.serialize(
            tx,
            access.project.institutionId,
            updated,
            false,
          );
        }

        // ACCEPT: revised proposal for final sign-off, never auto-approval
        // (OD-02). Boundary schema guarantees the revised fields.
        const title =
          body.proposed_title ?? proposal.alternative_topic_title ?? "";
        const duplicateWarning = await this.duplicateTitleWarning(
          tx,
          access,
          title,
        );
        const status =
          supervisorUserId !== null
            ? TopicProposalStatus.UNDER_SUPERVISOR_REVIEW
            : TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR;
        const revised = await tx.topic_proposals.create({
          data: {
            institution_id: access.project.institutionId,
            programme_id: access.project.programmeId,
            academic_session_id: access.project.academicSessionId,
            project_id: access.project.id,
            parent_proposal_id: proposal.id,
            iteration_number: proposal.iteration_number + 1,
            proposed_title: title,
            problem_statement: body.problem_statement ?? "",
            objectives: body.objectives ?? "",
            methodology: body.methodology ?? "",
            keywords: body.keywords ?? [],
            submitted_by_user_id: command.actor.userId,
            status: status as topic_proposal_status_enum,
          },
          select: PROPOSAL_SELECT,
        });
        await tx.topic_proposals.update({
          where: { id: proposal.id },
          data: {
            status:
              TopicProposalStatus.SUPERSEDED as topic_proposal_status_enum,
          },
        });
        await this.audit(tx, {
          access,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.TOPIC_ALTERNATIVE_RESPONDED,
          proposalId: proposal.id,
          previousState: { status: proposal.status },
          resultingState: {
            status: TopicProposalStatus.SUPERSEDED,
            response: body.response,
            revised_proposal_id: revised.id,
            revised_status: status,
            duplicate_title_warning: duplicateWarning,
          },
        });
        await notifySupervisor(revised.id);
        return this.serialize(
          tx,
          access.project.institutionId,
          revised,
          duplicateWarning,
        );
      },
    );
  }

  // -------------------------------------------------------------------------
  // Coordinator monitoring (FR-069, BR-26 read-only)
  // -------------------------------------------------------------------------

  async listCoordinatorTopicProposals(
    command: ListCoordinatorTopicProposalsCommand,
  ): Promise<ListCoordinatorTopicProposalsResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await loadCoordinatorScope(tx, {
          institutionId: command.institutionId,
          appointmentId: command.appointmentId,
          coordinatorUserId: command.actor.userId,
        });
        const projects = await tx.projects.findMany({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          select: {
            id: true,
            project_type: true,
            lifecycle_status: true,
          },
        });
        const projectIds = projects.map((row) => row.id);
        if (projectIds.length === 0) {
          return {
            items: [],
            next_cursor: null,
            has_more: false,
            limit: command.query.limit,
          };
        }

        const [groups, registrations, proposals, assignments] =
          await Promise.all([
            tx.project_groups.findMany({
              where: {
                institution_id: scope.institutionId,
                project_id: { in: projectIds },
              },
              select: { id: true, project_id: true, group_code: true },
            }),
            tx.student_project_registrations.findMany({
              where: {
                institution_id: scope.institutionId,
                project_id: { in: projectIds },
              },
              select: {
                id: true,
                project_id: true,
                student_user_id: true,
                matriculation_number: true,
              },
            }),
            tx.topic_proposals.findMany({
              where: {
                institution_id: scope.institutionId,
                project_id: { in: projectIds },
              },
              orderBy: [
                { iteration_number: "desc" },
                { submitted_at: "desc" },
              ],
              select: {
                id: true,
                project_id: true,
                iteration_number: true,
                status: true,
                submitted_at: true,
              },
            }),
            tx.project_supervision_history.findMany({
              where: {
                institution_id: scope.institutionId,
                project_id: { in: projectIds },
                assignment_status: "ACTIVE",
              },
              select: {
                project_id: true,
                supervisor_user_id: true,
                supervisor_record_id: true,
              },
            }),
          ]);
        const members =
          groups.length === 0
            ? []
            : await tx.project_group_members.findMany({
                where: {
                  institution_id: scope.institutionId,
                  group_id: { in: groups.map((row) => row.id) },
                  member_status: "ACTIVE",
                },
                select: {
                  group_id: true,
                  student_registration_id: true,
                  is_designated_submitter: true,
                },
              });
        const users = await this.loadUsers(tx, scope.institutionId, [
          ...registrations.map((row) => row.student_user_id),
          ...assignments.map((row) => row.supervisor_user_id),
        ]);

        const groupByProject = new Map(
          groups.map((row) => [row.project_id, row]),
        );
        const latestByProject = new Map<
          string,
          (typeof proposals)[number]
        >();
        for (const proposal of proposals) {
          if (!latestByProject.has(proposal.project_id)) {
            latestByProject.set(proposal.project_id, proposal);
          }
        }
        const supervisorByProject = new Map(
          assignments.map((row) => [
            row.project_id,
            users.get(row.supervisor_user_id)?.full_name ?? null,
          ]),
        );
        const supervisorRecords =
          assignments.length === 0
            ? []
            : await tx.supervisor_records.findMany({
                where: {
                  institution_id: scope.institutionId,
                  id: {
                    in: [
                      ...new Set(
                        assignments.map((row) => row.supervisor_record_id),
                      ),
                    ],
                  },
                },
                select: { id: true, eligibility_status: true },
              });
        const eligibilityByRecord = new Map(
          supervisorRecords.map((row) => [
            row.id,
            row.eligibility_status as SupervisorEligibilityStatus,
          ]),
        );
        const supervisorEligibilityByProject = new Map(
          assignments.map((row) => [
            row.project_id,
            eligibilityByRecord.get(row.supervisor_record_id) ?? null,
          ]),
        );
        const submitterRegistrationByGroup = new Map(
          members
            .filter((row) => row.is_designated_submitter)
            .map((row) => [row.group_id, row.student_registration_id]),
        );

        const items: CoordinatorTopicMonitoringItemWire[] = projects.map(
          (project) => {
            const group = groupByProject.get(project.id) ?? null;
            const projectRegistrations = registrations.filter(
              (row) => row.project_id === project.id,
            );
            const submitterRegistration =
              group !== null
                ? (projectRegistrations.find(
                    (row) =>
                      row.id ===
                      submitterRegistrationByGroup.get(group.id),
                  ) ?? null)
                : (projectRegistrations[0] ?? null);
            const latest = latestByProject.get(project.id) ?? null;
            return {
              project_id: project.id,
              project_type: project.project_type as ProjectType,
              lifecycle_status:
                project.lifecycle_status as ProjectLifecycleStatus,
              group_id: group?.id ?? null,
              group_code: group?.group_code ?? null,
              student_count: projectRegistrations.length,
              designated_submitter_full_name:
                submitterRegistration !== null
                  ? (users.get(submitterRegistration.student_user_id)
                      ?.full_name ?? null)
                  : null,
              designated_submitter_matriculation_number:
                submitterRegistration?.matriculation_number ?? null,
              topic_status:
                (latest?.status as TopicProposalStatus | undefined) ?? null,
              latest_proposal_id: latest?.id ?? null,
              latest_iteration_number: latest?.iteration_number ?? null,
              latest_submitted_at:
                latest?.submitted_at.toISOString() ?? null,
              assigned_supervisor_name:
                supervisorByProject.get(project.id) ?? null,
              assigned_supervisor_eligibility_status:
                supervisorEligibilityByProject.get(project.id) ?? null,
            };
          },
        );

        const search = command.query.search?.toLowerCase();
        const filtered = items.filter((item) => {
          if (command.query.topic_status !== undefined) {
            const wanted = command.query.topic_status;
            if (wanted === "NO_TOPIC_PROPOSED") {
              if (item.topic_status !== null) {
                return false;
              }
            } else if (item.topic_status !== wanted) {
              return false;
            }
          }
          if (search !== undefined) {
            const projectRegistrations = registrations.filter(
              (row) => row.project_id === item.project_id,
            );
            const haystacks = [
              item.group_code ?? "",
              ...projectRegistrations.flatMap((row) => [
                row.matriculation_number,
                users.get(row.student_user_id)?.full_name ?? "",
              ]),
            ];
            if (
              !haystacks.some((value) =>
                value.toLowerCase().includes(search),
              )
            ) {
              return false;
            }
          }
          return true;
        });

        let startIndex = 0;
        if (command.query.cursor !== undefined) {
          const cursorIndex = filtered.findIndex(
            (item) => item.project_id === command.query.cursor,
          );
          if (cursorIndex === -1) {
            throw validationError(
              "cursor",
              "cursor does not reference a project in this monitoring list.",
            );
          }
          startIndex = cursorIndex + 1;
        }
        const page = filtered.slice(
          startIndex,
          startIndex + command.query.limit,
        );
        const hasMore = startIndex + page.length < filtered.length;
        const last = page.at(-1) ?? null;
        return {
          items: page,
          next_cursor: hasMore && last !== null ? last.project_id : null,
          has_more: hasMore,
          limit: command.query.limit,
        };
      },
    );
  }
}
