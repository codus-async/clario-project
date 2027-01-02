import {
  ALLOWED_FILE_EXTENSIONS,
  ExtensionRequestStatus,
  MilestoneType,
  ProjectMilestoneState,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  Prisma,
  type extension_request_status_enum,
  type milestone_type_enum,
} from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import { MILESTONE_DEADLINE_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  materialiseDeadlineJobs,
  rescheduleDeadlineJobs,
} from "./deadline-jobs.js";
import {
  assertCoordinatorCommand,
  assertCoordinatorScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type { CoordinatorScope } from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import {
  deriveIsOverdue,
  materialiseMilestoneStatesForScope,
} from "./milestone-state.js";
import {
  serializeMilestone,
  type CoordinatorMilestoneListWire,
  type MilestoneMutationWire,
  type MilestoneRow,
  type ProgrammeGuidelinesWire,
  type ProgrammeMilestoneWire,
} from "./milestone.serializer.js";
import type {
  CreateMilestoneCommand,
  CreateMilestoneResult,
  DeleteMilestoneCommand,
  DeleteMilestoneResult,
  ListMilestonesCommand,
  ListMilestonesResult,
  ReorderMilestonesCommand,
  ReorderMilestonesResult,
  UpdateMilestoneCommand,
  UpdateMilestoneResult,
  UpdateProgrammeGuidelinesCommand,
  UpdateProgrammeGuidelinesResult,
} from "./milestone.types.js";
import { MILESTONES_MAX_PER_SCOPE } from "./schemas/milestones.schemas.js";

type Tx = Prisma.TransactionClient;

/**
 * F-29/F-30 milestone configuration and deadlines (REST Module C,
 * FR-087/FR-089–FR-097), Slice 5 Step 1.
 *
 * The coordinator configures an ordered 1..N milestone sequence for
 * their appointment scope (BR-03; programme/session never come from
 * the client), ending with at most one FINAL_SUBMISSION milestone in
 * last position. Deadlines are entered/displayed in the institution
 * timezone (FR-094), stored UTC, chronologically non-decreasing
 * along the sequence and inside the academic session's dates
 * (FR-095). Configuration is writable in UPCOMING+ACTIVE sessions,
 * read-only in CLOSED (approved decision 20); reads stay open.
 *
 * Configuring a milestone materialises `project_milestone_states`
 * for every existing project in scope (FR-098); allocation and topic
 * approval materialise/unlock for later projects (milestone-state.ts).
 * Deadline changes propagate to states with no approved extension
 * (FR-096/FR-097) and re-evaluate `is_overdue`; extension-protected
 * states keep their effective deadline (Step 6 interaction, pinned
 * by test before extensions exist). Deletion is allowed only when no
 * submissions and no project states reference the milestone
 * (decision 7); reordering is blocked once any submission exists in
 * the scope or any state has unlocked (FR-091 + gating coherence).
 *
 * Programme guidelines (FR-087) live on the programme-level column
 * (decision 8). Every mutation is audited in-transaction with
 * previous/resulting config values (FR-280; guidelines content itself
 * never enters audit), and deadline set/change notifies affected
 * project students + assigned supervisors via the outbox (FR-097,
 * summary + deep link only). IA/PA are denied by PEP classification
 * of the coordinator prefix (decision 6).
 */

const MILESTONE_SELECT = {
  id: true,
  institution_id: true,
  programme_id: true,
  academic_session_id: true,
  sequence_number: true,
  title: true,
  milestone_type: true,
  description_and_requirements: true,
  permitted_extensions: true,
  programme_deadline_utc: true,
  created_at: true,
  updated_at: true,
} as const;

interface ScopeContext {
  institutionName: string;
  institutionTimezone: string;
  sessionStartDate: Date;
  sessionEndDate: Date;
  projectGuidelinesMarkdown: string | null;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function milestoneNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Milestone not found in this coordinator scope.",
  );
}

/** Offset (ms) of `timeZone` from UTC at the given instant. */
function timeZoneOffsetMs(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(instant);
  const get = (type: string): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  const asUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour") % 24,
    get("minute"),
    get("second"),
  );
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** Converts a wall-clock date/time in `timeZone` to the UTC instant. */
function zonedWallTimeToUtc(
  dateOnly: Date,
  time: { hour: number; minute: number; second: number; ms: number },
  timeZone: string,
): Date {
  const [year, month, day] = dateOnly
    .toISOString()
    .slice(0, 10)
    .split("-")
    .map(Number) as [number, number, number];
  const guess = Date.UTC(
    year,
    month - 1,
    day,
    time.hour,
    time.minute,
    time.second,
    time.ms,
  );
  let utc = guess - timeZoneOffsetMs(new Date(guess), timeZone);
  // Re-evaluate once at the corrected instant (DST boundaries).
  utc = guess - timeZoneOffsetMs(new Date(utc), timeZone);
  return new Date(utc);
}

export interface MilestoneServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class MilestoneService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: MilestoneServiceDeps) {
    this.deps = deps.dependencies;
  }

  private async loadScope(
    tx: Tx,
    command: {
      institutionId: string;
      appointmentId: string;
      actor: { userId: string };
    },
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async loadContext(
    tx: Tx,
    scope: CoordinatorScope,
  ): Promise<ScopeContext> {
    const [institution, session, programme] = await Promise.all([
      tx.institutions.findUnique({
        where: { id: scope.institutionId },
        select: { name: true, timezone_iana: true },
      }),
      tx.academic_sessions.findFirst({
        where: {
          id: scope.academicSessionId,
          institution_id: scope.institutionId,
        },
        select: { start_date: true, end_date: true },
      }),
      tx.programmes.findFirst({
        where: { id: scope.programmeId, institution_id: scope.institutionId },
        select: { project_guidelines_markdown: true },
      }),
    ]);
    if (institution === null || session === null || programme === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Coordinator scope not found.",
      );
    }
    return {
      institutionName: institution.name,
      institutionTimezone: institution.timezone_iana,
      sessionStartDate: session.start_date,
      sessionEndDate: session.end_date,
      projectGuidelinesMarkdown: programme.project_guidelines_markdown,
    };
  }

  private async listMilestoneRows(
    tx: Tx,
    scope: CoordinatorScope,
  ): Promise<MilestoneRow[]> {
    return tx.programme_milestones.findMany({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      orderBy: { sequence_number: "asc" },
      select: MILESTONE_SELECT,
    });
  }

  private async stateCounts(
    tx: Tx,
    scope: CoordinatorScope,
    milestoneIds: readonly string[],
  ): Promise<Map<string, number>> {
    if (milestoneIds.length === 0) {
      return new Map();
    }
    const grouped = await tx.project_milestone_states.groupBy({
      by: ["milestone_id"],
      where: {
        institution_id: scope.institutionId,
        milestone_id: { in: [...milestoneIds] },
      },
      _count: { _all: true },
    });
    return new Map(grouped.map((row) => [row.milestone_id, row._count._all]));
  }

  private async serializeList(
    tx: Tx,
    scope: CoordinatorScope,
    context: ScopeContext,
    rows: MilestoneRow[],
  ): Promise<CoordinatorMilestoneListWire> {
    const counts = await this.stateCounts(
      tx,
      scope,
      rows.map((row) => row.id),
    );
    return {
      programme_id: scope.programmeId,
      programme_name: scope.programmeName,
      programme_code: scope.programmeCode,
      academic_session_id: scope.academicSessionId,
      academic_session_label: scope.academicSessionLabel,
      academic_session_status: scope.academicSessionStatus,
      institution_timezone: context.institutionTimezone,
      project_guidelines_markdown: context.projectGuidelinesMarkdown,
      milestones: rows.map((row) =>
        serializeMilestone(
          row,
          context.institutionTimezone,
          counts.get(row.id) ?? 0,
        ),
      ),
    };
  }

  /** FR-095: deadline inside the session's dates (institution timezone). */
  private assertDeadlineWithinSession(
    deadlineUtc: Date,
    context: ScopeContext,
  ): void {
    const start = zonedWallTimeToUtc(
      context.sessionStartDate,
      { hour: 0, minute: 0, second: 0, ms: 0 },
      context.institutionTimezone,
    );
    const end = zonedWallTimeToUtc(
      context.sessionEndDate,
      { hour: 23, minute: 59, second: 59, ms: 999 },
      context.institutionTimezone,
    );
    if (deadlineUtc.getTime() < start.getTime() || deadlineUtc.getTime() > end.getTime()) {
      throw validationError(
        "deadline_utc",
        `Deadline must fall within the academic session dates in ${context.institutionTimezone} (FR-095).`,
      );
    }
  }

  /** FR-095: deadlines non-decreasing along the sequence. */
  private assertChronology(
    ordered: readonly { sequence_number: number; programme_deadline_utc: Date }[],
  ): void {
    for (let i = 1; i < ordered.length; i += 1) {
      const previous = ordered[i - 1];
      const current = ordered[i];
      if (
        previous !== undefined &&
        current !== undefined &&
        current.programme_deadline_utc.getTime() <
          previous.programme_deadline_utc.getTime()
      ) {
        throw validationError(
          "deadline_utc",
          "Milestone deadlines must follow chronological order matching the milestone sequence (FR-095, AC-F30-02).",
        );
      }
    }
  }

  private assertTitleAvailable(
    rows: readonly MilestoneRow[],
    title: string,
    excludeId?: string,
  ): void {
    const clash = rows.some(
      (row) =>
        row.id !== excludeId &&
        row.title.toLowerCase() === title.toLowerCase(),
    );
    if (clash) {
      throw validationError(
        "title",
        "A milestone with this title already exists in this programme and academic session (FR-089).",
      );
    }
  }

  /**
   * FR-097: notify every affected project's students and assigned
   * supervisor of a milestone deadline set/change. Summary + deep
   * link only (FR-248); one outbox row per recipient per project.
   */
  private async notifyDeadline(
    tx: Tx,
    scope: CoordinatorScope,
    context: ScopeContext,
    milestone: MilestoneRow,
  ): Promise<void> {
    const projects = await tx.projects.findMany({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: { id: true },
    });
    if (projects.length === 0) {
      return;
    }
    const projectIds = projects.map((project) => project.id);
    const [registrations, supervision] = await Promise.all([
      tx.student_project_registrations.findMany({
        where: {
          institution_id: scope.institutionId,
          project_id: { in: projectIds },
        },
        select: { project_id: true, student_user_id: true },
      }),
      tx.project_supervision_history.findMany({
        where: {
          institution_id: scope.institutionId,
          project_id: { in: projectIds },
          assignment_status: "ACTIVE",
        },
        select: { project_id: true, supervisor_user_id: true },
      }),
    ]);
    const recipientsByProject = new Map<string, Set<string>>();
    for (const row of registrations) {
      if (row.project_id === null) continue;
      const set = recipientsByProject.get(row.project_id) ?? new Set();
      set.add(row.student_user_id);
      recipientsByProject.set(row.project_id, set);
    }
    for (const row of supervision) {
      const set = recipientsByProject.get(row.project_id) ?? new Set();
      set.add(row.supervisor_user_id);
      recipientsByProject.set(row.project_id, set);
    }
    const userIds = [
      ...new Set([...recipientsByProject.values()].flatMap((set) => [...set])),
    ];
    if (userIds.length === 0) {
      return;
    }
    const users = await tx.users.findMany({
      where: { id: { in: userIds }, institution_id: scope.institutionId },
      select: { id: true, full_name: true, email: true },
    });
    const usersById = new Map(users.map((user) => [user.id, user]));
    for (const [projectId, recipientIds] of recipientsByProject) {
      for (const recipientId of recipientIds) {
        const recipient = usersById.get(recipientId);
        if (recipient === undefined) continue;
        await tx.transactional_outbox_events.create({
          data: {
            institution_id: scope.institutionId,
            event_type: MILESTONE_DEADLINE_NOTIFICATION_EVENT,
            aggregate_type: "project",
            aggregate_id: projectId,
            payload_jsonb: {
              institution_id: scope.institutionId,
              institution_name: context.institutionName,
              email: recipient.email,
              full_name: recipient.full_name,
              programme_name: scope.programmeName,
              programme_code: scope.programmeCode,
              academic_session_label: scope.academicSessionLabel,
              deep_link_path: `/projects/${projectId}/workspace`,
              project_id: projectId,
              milestone_title: milestone.title,
              deadline_utc: milestone.programme_deadline_utc.toISOString(),
              institution_timezone: context.institutionTimezone,
            } satisfies Prisma.InputJsonObject,
          },
        });
      }
    }
  }

  private auditSnapshot(row: MilestoneRow): Record<string, AuditStateSnapshot> {
    return {
      sequence_number: row.sequence_number,
      title: row.title,
      milestone_type: row.milestone_type,
      permitted_extensions: [...row.permitted_extensions],
      deadline_utc: row.programme_deadline_utc.toISOString(),
    };
  }

  // -------------------------------------------------------------------------
  // List (FR-089/FR-092 read side; reads open in CLOSED sessions)
  // -------------------------------------------------------------------------

  async listMilestones(
    command: ListMilestonesCommand,
  ): Promise<ListMilestonesResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const context = await this.loadContext(tx, scope);
        const rows = await this.listMilestoneRows(tx, scope);
        return this.serializeList(tx, scope, context, rows);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Create (FR-089/FR-093, AC-F29-01, AC-F30-01/02)
  // -------------------------------------------------------------------------

  async createMilestone(
    command: CreateMilestoneCommand,
  ): Promise<CreateMilestoneResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const rows = await this.listMilestoneRows(tx, scope);
        const { body } = command;

        if (rows.length >= MILESTONES_MAX_PER_SCOPE) {
          throw validationError(
            "title",
            `At most ${String(MILESTONES_MAX_PER_SCOPE)} milestones may be configured per programme and academic session.`,
          );
        }
        const nextSequence = rows.length + 1;
        if (
          body.sequence_number !== undefined &&
          body.sequence_number !== nextSequence
        ) {
          throw validationError(
            "sequence_number",
            `New milestones append at sequence ${String(nextSequence)}; use the order endpoint to reorder (FR-091).`,
          );
        }
        const finalExists = rows.some(
          (row) => row.milestone_type === MilestoneType.FINAL_SUBMISSION,
        );
        if (finalExists) {
          throw validationError(
            "milestone_type",
            "The FINAL_SUBMISSION milestone must be last; no milestone may be appended after it (FR-089).",
          );
        }
        this.assertTitleAvailable(rows, body.title);
        const deadlineUtc = new Date(body.deadline_utc);
        this.assertDeadlineWithinSession(deadlineUtc, context);
        const previous = rows[rows.length - 1];
        if (
          previous !== undefined &&
          deadlineUtc.getTime() < previous.programme_deadline_utc.getTime()
        ) {
          throw validationError(
            "deadline_utc",
            "Milestone deadlines must follow chronological order matching the milestone sequence (FR-095, AC-F30-02).",
          );
        }

        const now = new Date();
        const created = await tx.programme_milestones.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            sequence_number: nextSequence,
            title: body.title,
            milestone_type: body.milestone_type as milestone_type_enum,
            description_and_requirements: body.description_and_requirements,
            permitted_extensions: [
              ...(body.permitted_extensions ?? ALLOWED_FILE_EXTENSIONS),
            ],
            programme_deadline_utc: deadlineUtc,
            created_by_coordinator_id: command.actor.userId,
            created_at: now,
            updated_at: now,
          },
          select: MILESTONE_SELECT,
        });

        const statesCreated = await materialiseMilestoneStatesForScope(tx, {
          institutionId: scope.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          milestone: created,
          now,
        });

        // F-79 (FR-272/FR-274): schedule reminder/overdue jobs for
        // every state of the new milestone (future triggers only;
        // the sweep reconciles anything missed).
        const createdStates = await tx.project_milestone_states.findMany({
          where: {
            institution_id: scope.institutionId,
            milestone_id: created.id,
          },
          select: { project_id: true },
        });
        for (const state of createdStates) {
          await materialiseDeadlineJobs(tx, {
            institutionId: scope.institutionId,
            projectId: state.project_id,
            milestoneId: created.id,
            deadline: created.programme_deadline_utc,
            now,
            includePastTriggers: false,
          });
        }

        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.MILESTONE_CONFIGURED,
            targetEntityType: "programme_milestones",
            targetEntityId: created.id,
            resultingState: {
              ...this.auditSnapshot(created),
              project_states_created: statesCreated,
            },
          },
        );
        await this.notifyDeadline(tx, scope, context, created);

        const wire: MilestoneMutationWire = {
          ...serializeMilestone(
            created,
            context.institutionTimezone,
            statesCreated,
          ),
          project_states_deadline_updated: 0,
        };
        return wire;
      },
    );
  }

  // -------------------------------------------------------------------------
  // Update (FR-091/FR-093/FR-096/FR-097)
  // -------------------------------------------------------------------------

  async updateMilestone(
    command: UpdateMilestoneCommand,
  ): Promise<UpdateMilestoneResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const rows = await this.listMilestoneRows(tx, scope);
        const existing = rows.find((row) => row.id === command.milestoneId);
        if (existing === undefined) {
          throw milestoneNotFound();
        }
        const { body } = command;
        const next: MilestoneRow = {
          ...existing,
          title: body.title ?? existing.title,
          description_and_requirements:
            body.description_and_requirements ??
            existing.description_and_requirements,
          milestone_type: body.milestone_type ?? existing.milestone_type,
          permitted_extensions:
            body.permitted_extensions !== undefined
              ? [...body.permitted_extensions]
              : [...existing.permitted_extensions],
          programme_deadline_utc:
            body.deadline_utc !== undefined
              ? new Date(body.deadline_utc)
              : existing.programme_deadline_utc,
        };
        const changed =
          next.title !== existing.title ||
          next.description_and_requirements !==
            existing.description_and_requirements ||
          next.milestone_type !== existing.milestone_type ||
          next.permitted_extensions.join(",") !==
            existing.permitted_extensions.join(",") ||
          next.programme_deadline_utc.getTime() !==
            existing.programme_deadline_utc.getTime();
        const counts = await this.stateCounts(tx, scope, [existing.id]);
        if (!changed) {
          return {
            ...serializeMilestone(
              existing,
              context.institutionTimezone,
              counts.get(existing.id) ?? 0,
            ),
            project_states_deadline_updated: 0,
          };
        }

        this.assertTitleAvailable(rows, next.title, existing.id);
        const isLast = existing.sequence_number === rows.length;
        if (
          next.milestone_type === MilestoneType.FINAL_SUBMISSION &&
          existing.milestone_type !== MilestoneType.FINAL_SUBMISSION
        ) {
          if (!isLast) {
            throw validationError(
              "milestone_type",
              "The FINAL_SUBMISSION milestone must be last in the sequence (FR-089).",
            );
          }
          if (
            rows.some(
              (row) =>
                row.id !== existing.id &&
                row.milestone_type === MilestoneType.FINAL_SUBMISSION,
            )
          ) {
            throw validationError(
              "milestone_type",
              "Only one FINAL_SUBMISSION milestone may be configured per programme and academic session (FR-089).",
            );
          }
        }
        if (next.milestone_type !== existing.milestone_type) {
          const submissions = await tx.submission_versions.count({
            where: {
              institution_id: scope.institutionId,
              milestone_id: existing.id,
            },
          });
          if (submissions > 0) {
            throw validationError(
              "milestone_type",
              "Milestone type cannot change after student submissions exist (FR-091).",
            );
          }
        }
        this.assertDeadlineWithinSession(next.programme_deadline_utc, context);
        this.assertChronology(
          rows.map((row) => (row.id === existing.id ? next : row)),
        );

        const now = new Date();
        const updated = await tx.programme_milestones.update({
          where: { id: existing.id },
          data: {
            title: next.title,
            description_and_requirements: next.description_and_requirements,
            milestone_type: next.milestone_type as milestone_type_enum,
            permitted_extensions: next.permitted_extensions,
            programme_deadline_utc: next.programme_deadline_utc,
            updated_at: now,
          },
          select: MILESTONE_SELECT,
        });

        // FR-096/FR-097: propagate a deadline change to states with no
        // approved extension; extension-protected states keep their
        // effective deadline. Re-evaluate is_overdue per state.
        let statesDeadlineUpdated = 0;
        const deadlineChanged =
          next.programme_deadline_utc.getTime() !==
          existing.programme_deadline_utc.getTime();
        if (deadlineChanged) {
          const [states, approvedExtensions] = await Promise.all([
            tx.project_milestone_states.findMany({
              where: {
                institution_id: scope.institutionId,
                milestone_id: existing.id,
              },
              select: {
                id: true,
                project_id: true,
                progress_state: true,
                effective_deadline_utc: true,
              },
            }),
            tx.deadline_extension_requests.findMany({
              where: {
                institution_id: scope.institutionId,
                milestone_id: existing.id,
                status:
                  ExtensionRequestStatus.APPROVED as extension_request_status_enum,
              },
              select: { project_id: true },
            }),
          ]);
          const protectedProjects = new Set(
            approvedExtensions.map((row) => row.project_id),
          );
          for (const state of states) {
            if (protectedProjects.has(state.project_id)) {
              continue;
            }
            await tx.project_milestone_states.update({
              where: { id: state.id },
              data: {
                effective_deadline_utc: next.programme_deadline_utc,
                is_overdue: deriveIsOverdue({
                  progressState: state.progress_state,
                  effectiveDeadlineUtc: next.programme_deadline_utc,
                  now,
                }),
                updated_at: now,
              },
            });
            // F-79 (FR-274): pending jobs follow the moved deadline.
            await rescheduleDeadlineJobs(tx, {
              institutionId: scope.institutionId,
              projectId: state.project_id,
              milestoneId: existing.id,
              deadline: next.programme_deadline_utc,
              now,
            });
            statesDeadlineUpdated += 1;
          }
        }

        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.MILESTONE_UPDATED,
            targetEntityType: "programme_milestones",
            targetEntityId: existing.id,
            previousState: this.auditSnapshot(existing),
            resultingState: {
              ...this.auditSnapshot(updated),
              project_states_deadline_updated: statesDeadlineUpdated,
            },
          },
        );
        if (deadlineChanged) {
          await this.notifyDeadline(tx, scope, context, updated);
        }

        return {
          ...serializeMilestone(
            updated,
            context.institutionTimezone,
            counts.get(existing.id) ?? 0,
          ),
          project_states_deadline_updated: statesDeadlineUpdated,
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // Delete (FR-091, AC-F29-03, decision 7)
  // -------------------------------------------------------------------------

  async deleteMilestone(
    command: DeleteMilestoneCommand,
  ): Promise<DeleteMilestoneResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const rows = await this.listMilestoneRows(tx, scope);
        const existing = rows.find((row) => row.id === command.milestoneId);
        if (existing === undefined) {
          throw milestoneNotFound();
        }
        const [submissions, states, extensions] = await Promise.all([
          tx.submission_versions.count({
            where: {
              institution_id: scope.institutionId,
              milestone_id: existing.id,
            },
          }),
          tx.project_milestone_states.count({
            where: {
              institution_id: scope.institutionId,
              milestone_id: existing.id,
            },
          }),
          tx.deadline_extension_requests.count({
            where: {
              institution_id: scope.institutionId,
              milestone_id: existing.id,
            },
          }),
        ]);
        if (submissions > 0) {
          throw validationError(
            "milestone_id",
            "A milestone with student submissions cannot be deleted (FR-091, AC-F29-03).",
          );
        }
        if (states > 0 || extensions > 0) {
          throw validationError(
            "milestone_id",
            "A milestone referenced by project states or extension requests cannot be deleted; edit it in place instead (decision 7).",
          );
        }

        await tx.programme_milestones.delete({ where: { id: existing.id } });
        // Keep the sequence contiguous 1..N (no states reference these
        // milestones yet, so renumbering cannot orphan progress).
        const now = new Date();
        for (const row of rows) {
          if (row.sequence_number > existing.sequence_number) {
            await tx.programme_milestones.update({
              where: { id: row.id },
              data: { sequence_number: row.sequence_number - 1, updated_at: now },
            });
          }
        }

        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.MILESTONE_DELETED,
            targetEntityType: "programme_milestones",
            targetEntityId: existing.id,
            previousState: this.auditSnapshot(existing),
            resultingState: { deleted: true },
          },
        );

        return serializeMilestone(existing, context.institutionTimezone, 0);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Reorder (FR-091)
  // -------------------------------------------------------------------------

  async reorderMilestones(
    command: ReorderMilestonesCommand,
  ): Promise<ReorderMilestonesResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const rows = await this.listMilestoneRows(tx, scope);
        const requested = command.body.milestone_ids;
        const byId = new Map(rows.map((row) => [row.id, row]));
        if (
          requested.length !== rows.length ||
          requested.some((id) => !byId.has(id))
        ) {
          throw validationError(
            "milestone_ids",
            "milestone_ids must be an exact permutation of this scope's milestones (FR-091).",
          );
        }
        const ordered = requested.map((id) => byId.get(id) as MilestoneRow);
        const unchanged = ordered.every(
          (row, index) => row.sequence_number === index + 1,
        );
        if (unchanged) {
          return this.serializeList(tx, scope, context, rows);
        }
        const last = ordered[ordered.length - 1];
        if (
          ordered.some(
            (row, index) =>
              row.milestone_type === MilestoneType.FINAL_SUBMISSION &&
              index !== ordered.length - 1,
          ) ||
          (last !== undefined &&
            rows.some(
              (row) => row.milestone_type === MilestoneType.FINAL_SUBMISSION,
            ) &&
            last.milestone_type !== MilestoneType.FINAL_SUBMISSION)
        ) {
          throw validationError(
            "milestone_ids",
            "The FINAL_SUBMISSION milestone must remain last in the sequence (FR-089).",
          );
        }
        this.assertChronology(
          ordered.map((row, index) => ({
            sequence_number: index + 1,
            programme_deadline_utc: row.programme_deadline_utc,
          })),
        );
        const [submissions, unlockedStates] = await Promise.all([
          tx.submission_versions.count({
            where: {
              institution_id: scope.institutionId,
              milestone_id: { in: rows.map((row) => row.id) },
            },
          }),
          tx.project_milestone_states.count({
            where: {
              institution_id: scope.institutionId,
              progress_state: {
                not: ProjectMilestoneState.LOCKED as never,
              },
              programme_milestones: {
                programme_id: scope.programmeId,
                academic_session_id: scope.academicSessionId,
              },
            },
          }),
        ]);
        if (submissions > 0) {
          throw validationError(
            "milestone_ids",
            "Milestones cannot be reordered after student submissions exist in this scope (FR-091).",
          );
        }
        if (unlockedStates > 0) {
          throw validationError(
            "milestone_ids",
            "Milestones cannot be reordered once project progress has unlocked (FR-090 gating coherence).",
          );
        }

        const now = new Date();
        // Two-phase renumber via a large offset so the unique
        // (scope, sequence) constraints never collide mid-swap.
        const OFFSET = 1000;
        for (const row of rows) {
          await tx.programme_milestones.update({
            where: { id: row.id },
            data: { sequence_number: row.sequence_number + OFFSET },
          });
          await tx.project_milestone_states.updateMany({
            where: {
              institution_id: scope.institutionId,
              milestone_id: row.id,
            },
            data: { sequence_number: row.sequence_number + OFFSET },
          });
        }
        for (const [index, row] of ordered.entries()) {
          await tx.programme_milestones.update({
            where: { id: row.id },
            data: { sequence_number: index + 1, updated_at: now },
          });
          await tx.project_milestone_states.updateMany({
            where: {
              institution_id: scope.institutionId,
              milestone_id: row.id,
            },
            data: { sequence_number: index + 1, updated_at: now },
          });
        }

        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.MILESTONE_UPDATED,
            targetEntityType: "programmes",
            targetEntityId: scope.programmeId,
            previousState: {
              milestone_order: rows.map((row) => row.id),
            },
            resultingState: {
              milestone_order: [...requested],
            },
          },
        );

        const reordered = await this.listMilestoneRows(tx, scope);
        return this.serializeList(tx, scope, context, reordered);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Programme guidelines (FR-087, decision 8)
  // -------------------------------------------------------------------------

  async updateProgrammeGuidelines(
    command: UpdateProgrammeGuidelinesCommand,
  ): Promise<UpdateProgrammeGuidelinesResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const raw = command.body.project_guidelines_markdown;
        const next = raw === null || raw.trim().length === 0 ? null : raw;
        const previous = context.projectGuidelinesMarkdown;
        if (next === previous) {
          const wire: ProgrammeGuidelinesWire = {
            programme_id: scope.programmeId,
            project_guidelines_markdown: previous,
          };
          return wire;
        }
        await tx.programmes.update({
          where: { id: scope.programmeId },
          data: { project_guidelines_markdown: next, updated_at: new Date() },
        });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.PROGRAMME_GUIDELINES_UPDATED,
            targetEntityType: "programmes",
            targetEntityId: scope.programmeId,
            // Content never enters audit — presence/length only.
            previousState: {
              guidelines_present: previous !== null,
              guidelines_length: previous?.length ?? 0,
            },
            resultingState: {
              guidelines_present: next !== null,
              guidelines_length: next?.length ?? 0,
            },
          },
        );
        return {
          programme_id: scope.programmeId,
          project_guidelines_markdown: next,
        };
      },
    );
  }
}
