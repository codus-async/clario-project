import {
  DEFENCE_MAX_DURATION_MINUTES,
  DefenceScheduleStatus,
  ExaminerAppointmentStatus,
  ProjectLifecycleStatus,
  type DefenceScheduleWarning,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { DEFENCE_SCHEDULE_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorCommand,
  assertExaminationScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type { CoordinatorScope } from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import {
  serializeDefenceSchedule,
  type DefenceScheduleRow,
} from "./defence-schedule.serializer.js";
import type {
  CompleteDefenceScheduleCommand,
  CompleteDefenceScheduleResult,
  CreateDefenceScheduleCommand,
  CreateDefenceScheduleResult,
  DeleteDefenceScheduleCommand,
  DeleteDefenceScheduleResult,
  GetDefenceScheduleCommand,
  GetDefenceScheduleResult,
  ListDefenceSchedulesCommand,
  ListDefenceSchedulesResult,
  UpdateDefenceScheduleCommand,
  UpdateDefenceScheduleResult,
} from "./defence-schedule.types.js";

type Tx = Prisma.TransactionClient;

/**
 * F-49 defence scheduling (FR-165–FR-168, Slice 6 Step 2).
 *
 * One row per project (schema unique): create schedules, PATCH
 * reschedules in place flipping SCHEDULED → RESCHEDULED (FR-167),
 * cancellation deletes before completion (decision 8 — no CANCELLED
 * enum; re-create is then allowed), and the coordinator marks
 * COMPLETED (decision 11 — gates defence scores in Step 4).
 * Scheduling requires FINAL_SUBMITTED/UNDER_EXAMINATION (decision
 * 10); changes are blocked after COMPLETED and after result
 * approval/publication (FR-167). Completion is idempotent and
 * blocked before the scheduled start (a defence cannot be completed
 * before it begins; completing during the slot is allowed).
 *
 * Overlap (decision 9, FR-166/AC-F49-03): an ACTIVE-appointed
 * examiner of this project appointed to another project with an
 * overlapping defence, or the same panel overlapping, blocks with
 * 409 `DEFENCE_SCHEDULE_CONFLICT`; the same venue (case-insensitive)
 * overlapping only warns via `warnings` on the mutation response.
 * Checks run institution-wide under the per-institution lifecycle
 * lock, so parallel overlapping creates serialise exactly-one.
 *
 * CLOSED sessions stay writable under the narrow examination
 * carve-out (decision 20); archived programmes block. Cross-scope
 * project/schedule reads are indistinguishable 404s. Audit carries
 * IDs/status/dates only — never venue or instructions text.
 * Notifications are outbox-only to students/group members + ACTIVE
 * supervisor + ACTIVE examiners, detailing date/time/venue
 * (FR-168) with summary + deep link; instructions text never enters
 * the payload. IA/PA are denied by PEP classification of the
 * coordinator prefix.
 */

const SCHEDULE_SELECT = {
  id: true,
  project_id: true,
  panel_id: true,
  defence_date: true,
  start_time_utc: true,
  end_time_utc: true,
  venue_location: true,
  instructions_notes: true,
  status: true,
  created_at: true,
  updated_at: true,
} as const;

interface ProjectRow {
  id: string;
  lifecycle_status: string;
  result_approval_status: string;
  published_at: Date | null;
}

interface ScopeContext {
  institutionName: string;
  institutionTimezone: string;
  sessionStartDate: string;
  sessionEndDate: string;
}

type DefenceAction = "SCHEDULED" | "RESCHEDULED" | "CANCELLED" | "COMPLETED";

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function stateConflict(detail: string): AppError {
  return new AppError(ERROR_CODES.DEFENCE_SCHEDULE_STATE_CONFLICT, detail);
}

function overlapConflict(detail: string): AppError {
  return new AppError(ERROR_CODES.DEFENCE_SCHEDULE_CONFLICT, detail);
}

function scheduleNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Defence schedule not found.",
  );
}

/** Calendar date (YYYY-MM-DD) of an instant in `timeZone`. */
function zonedDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(instant);
  const get = (type: string): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

export interface DefenceScheduleServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class DefenceScheduleService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: DefenceScheduleServiceDeps) {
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
    const [institution, session] = await Promise.all([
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
    ]);
    if (institution === null || session === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Coordinator scope not found.",
      );
    }
    return {
      institutionName: institution.name,
      institutionTimezone: institution.timezone_iana,
      sessionStartDate: session.start_date.toISOString().slice(0, 10),
      sessionEndDate: session.end_date.toISOString().slice(0, 10),
    };
  }

  private async loadProject(
    tx: Tx,
    scope: CoordinatorScope,
    projectId: string,
  ): Promise<ProjectRow> {
    const project = await tx.projects.findFirst({
      where: {
        id: projectId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: {
        id: true,
        lifecycle_status: true,
        result_approval_status: true,
        published_at: true,
      },
    });
    if (project === null) {
      throw new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Project not found.");
    }
    return project;
  }

  private async loadSchedule(
    tx: Tx,
    scope: CoordinatorScope,
    scheduleId: string,
  ): Promise<DefenceScheduleRow> {
    const schedule = await tx.defence_schedules.findFirst({
      where: {
        id: scheduleId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: SCHEDULE_SELECT,
    });
    if (schedule === null) throw scheduleNotFound();
    return schedule;
  }

  private async assertPanelInScope(
    tx: Tx,
    scope: CoordinatorScope,
    panelId: string | null,
  ): Promise<void> {
    if (panelId === null) return;
    const panel = await tx.examination_panels.findFirst({
      where: {
        id: panelId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: { id: true },
    });
    if (panel === null) {
      throw validationError(
        "panel_id",
        "panel_id does not reference an examination panel in this programme and academic session scope (BR-03).",
      );
    }
  }

  private resultsApprovedOrPublished(project: ProjectRow): boolean {
    return (
      project.lifecycle_status === ProjectLifecycleStatus.RESULTS_APPROVED ||
      project.lifecycle_status ===
        ProjectLifecycleStatus.RESULTS_PUBLISHED ||
      project.lifecycle_status === ProjectLifecycleStatus.COMPLETED ||
      project.result_approval_status === "APPROVED_READY_FOR_PUBLICATION" ||
      project.result_approval_status === "PENDING_COORDINATOR_REAPPROVAL" ||
      project.result_approval_status === "PUBLISHED" ||
      project.published_at !== null
    );
  }

  /** Decision 10 + FR-167 gate for create/reschedule. */
  private assertSchedulable(project: ProjectRow): void {
    if (this.resultsApprovedOrPublished(project)) {
      throw stateConflict(
        "Results for this project have been approved or published; the defence schedule can no longer change (FR-167).",
      );
    }
    if (
      project.lifecycle_status !== ProjectLifecycleStatus.FINAL_SUBMITTED &&
      project.lifecycle_status !== ProjectLifecycleStatus.UNDER_EXAMINATION
    ) {
      throw stateConflict(
        "A defence can only be scheduled after the final submission (project must be FINAL_SUBMITTED or UNDER_EXAMINATION).",
      );
    }
  }

  private assertTiming(
    context: ScopeContext,
    input: { defenceDate: string; start: Date; end: Date },
  ): void {
    if (input.end.getTime() <= input.start.getTime()) {
      throw validationError(
        "end_time",
        "end_time must be after start_time (FR-165).",
      );
    }
    const durationMinutes =
      (input.end.getTime() - input.start.getTime()) / 60_000;
    if (durationMinutes > DEFENCE_MAX_DURATION_MINUTES) {
      throw validationError(
        "end_time",
        `A defence slot must not exceed ${String(DEFENCE_MAX_DURATION_MINUTES)} minutes.`,
      );
    }
    if (
      input.defenceDate < context.sessionStartDate ||
      input.defenceDate > context.sessionEndDate
    ) {
      throw validationError(
        "defence_date",
        "defence_date must fall within the academic session dates (FR-165).",
      );
    }
    if (
      zonedDate(input.start, context.institutionTimezone) !==
        input.defenceDate ||
      zonedDate(input.end, context.institutionTimezone) !== input.defenceDate
    ) {
      throw validationError(
        "defence_date",
        `defence_date must be the ${context.institutionTimezone} calendar date of start_time and end_time (same-day slot, NFR-DOM).`,
      );
    }
  }

  /**
   * Decision 9 overlap check, institution-wide. Examiner/panel
   * double-booking blocks; venue overlap warns. `excludeScheduleId`
   * is the schedule being rescheduled (never conflicts with itself).
   */
  private async checkOverlap(
    tx: Tx,
    scope: CoordinatorScope,
    input: {
      projectId: string;
      panelId: string | null;
      start: Date;
      end: Date;
      venue: string;
      excludeScheduleId: string | null;
    },
  ): Promise<DefenceScheduleWarning[]> {
    const overlapping = await tx.defence_schedules.findMany({
      where: {
        institution_id: scope.institutionId,
        ...(input.excludeScheduleId === null
          ? {}
          : { id: { not: input.excludeScheduleId } }),
        start_time_utc: { lt: input.end },
        end_time_utc: { gt: input.start },
      },
      select: { id: true, project_id: true, panel_id: true, venue_location: true },
    });
    if (overlapping.length === 0) return [];

    if (
      input.panelId !== null &&
      overlapping.some((row) => row.panel_id === input.panelId)
    ) {
      throw overlapConflict(
        "This examination panel is already scheduled for an overlapping defence (FR-166).",
      );
    }

    const otherProjectIds = [
      ...new Set(
        overlapping
          .map((row) => row.project_id)
          .filter((id) => id !== input.projectId),
      ),
    ];
    if (otherProjectIds.length > 0) {
      const ownExaminers = await tx.examiner_appointments.findMany({
        where: {
          institution_id: scope.institutionId,
          project_id: input.projectId,
          status: ExaminerAppointmentStatus.ACTIVE,
        },
        select: { examiner_user_id: true },
      });
      if (ownExaminers.length > 0) {
        const clash = await tx.examiner_appointments.findFirst({
          where: {
            institution_id: scope.institutionId,
            project_id: { in: otherProjectIds },
            examiner_user_id: {
              in: ownExaminers.map((row) => row.examiner_user_id),
            },
            status: ExaminerAppointmentStatus.ACTIVE,
          },
          select: { id: true },
        });
        if (clash !== null) {
          throw overlapConflict(
            "An appointed examiner for this project is already scheduled for an overlapping defence (FR-166, AC-F49-03).",
          );
        }
      }
    }

    const venueKey = input.venue.trim().toLowerCase();
    return overlapping
      .filter((row) => row.venue_location.trim().toLowerCase() === venueKey)
      .map((row) => ({
        code: "VENUE_OVERLAP" as const,
        message:
          "Another defence is scheduled at this venue at an overlapping time.",
        conflicting_schedule_id: row.id,
        conflicting_project_id: row.project_id,
      }));
  }

  /** FR-168 recipients: students/group + ACTIVE supervisor + examiners. */
  private async notifyParticipants(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      context: ScopeContext;
      schedule: DefenceScheduleRow;
      action: DefenceAction;
    },
  ): Promise<void> {
    const { scope, context, schedule, action } = input;
    const [registrations, groupMembers, supervision, appointments] =
      await Promise.all([
        tx.student_project_registrations.findMany({
          where: {
            institution_id: scope.institutionId,
            project_id: schedule.project_id,
          },
          select: { student_user_id: true },
        }),
        tx.project_group_members.findMany({
          where: {
            institution_id: scope.institutionId,
            project_id: schedule.project_id,
            member_status: "ACTIVE",
          },
          select: { student_user_id: true },
        }),
        tx.project_supervision_history.findMany({
          where: {
            institution_id: scope.institutionId,
            project_id: schedule.project_id,
            assignment_status: "ACTIVE",
          },
          select: { supervisor_user_id: true },
        }),
        tx.examiner_appointments.findMany({
          where: {
            institution_id: scope.institutionId,
            project_id: schedule.project_id,
            status: ExaminerAppointmentStatus.ACTIVE,
          },
          select: { examiner_user_id: true },
        }),
      ]);

    const recipients = new Map<string, "STUDENT" | "SUPERVISOR" | "EXAMINER">();
    for (const row of registrations) {
      recipients.set(row.student_user_id, "STUDENT");
    }
    for (const row of groupMembers) {
      if (!recipients.has(row.student_user_id)) {
        recipients.set(row.student_user_id, "STUDENT");
      }
    }
    for (const row of supervision) {
      if (!recipients.has(row.supervisor_user_id)) {
        recipients.set(row.supervisor_user_id, "SUPERVISOR");
      }
    }
    for (const row of appointments) {
      // Examiner deep link wins for a dual-hatted recipient.
      recipients.set(row.examiner_user_id, "EXAMINER");
    }
    if (recipients.size === 0) return;

    const users = await tx.users.findMany({
      where: {
        id: { in: [...recipients.keys()] },
        institution_id: scope.institutionId,
      },
      select: { id: true, full_name: true, email: true },
    });
    for (const user of users) {
      const kind = recipients.get(user.id) ?? "STUDENT";
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: scope.institutionId,
          event_type: DEFENCE_SCHEDULE_NOTIFICATION_EVENT,
          aggregate_type: "project",
          aggregate_id: schedule.project_id,
          payload_jsonb: {
            institution_id: scope.institutionId,
            institution_name: context.institutionName,
            email: user.email,
            full_name: user.full_name,
            programme_name: scope.programmeName,
            programme_code: scope.programmeCode,
            academic_session_label: scope.academicSessionLabel,
            deep_link_path:
              kind === "EXAMINER"
                ? `/examiner/projects/${schedule.project_id}`
                : `/projects/${schedule.project_id}/workspace`,
            project_id: schedule.project_id,
            recipient_kind: kind,
            action,
            defence_date: schedule.defence_date.toISOString().slice(0, 10),
            start_time_utc: schedule.start_time_utc.toISOString(),
            end_time_utc: schedule.end_time_utc.toISOString(),
            institution_timezone: context.institutionTimezone,
            venue_location: schedule.venue_location,
            status: schedule.status,
          } satisfies Prisma.InputJsonObject,
        },
      });
    }
  }

  private snapshot(row: DefenceScheduleRow): Record<string, string | null> {
    return {
      panel_id: row.panel_id,
      defence_date: row.defence_date.toISOString().slice(0, 10),
      start_time_utc: row.start_time_utc.toISOString(),
      end_time_utc: row.end_time_utc.toISOString(),
      status: row.status,
    };
  }

  // -----------------------------------------------------------------------
  // Create (FR-165/FR-166/FR-168, AC-F49-01/03)
  // -----------------------------------------------------------------------

  async createSchedule(
    command: CreateDefenceScheduleCommand,
  ): Promise<CreateDefenceScheduleResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const project = await this.loadProject(tx, scope, command.body.project_id);
        this.assertSchedulable(project);
        await this.assertPanelInScope(tx, scope, command.body.panel_id);

        const existing = await tx.defence_schedules.findFirst({
          where: {
            institution_id: scope.institutionId,
            project_id: project.id,
          },
          select: { id: true },
        });
        if (existing !== null) {
          throw stateConflict(
            `This project already has a defence schedule (${existing.id}); reschedule it with PATCH instead of creating another.`,
          );
        }

        const start = new Date(command.body.start_time);
        const end = new Date(command.body.end_time);
        this.assertTiming(context, {
          defenceDate: command.body.defence_date,
          start,
          end,
        });
        const warnings = await this.checkOverlap(tx, scope, {
          projectId: project.id,
          panelId: command.body.panel_id,
          start,
          end,
          venue: command.body.venue_location,
          excludeScheduleId: null,
        });

        const schedule = await tx.defence_schedules.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            project_id: project.id,
            panel_id: command.body.panel_id,
            defence_date: new Date(`${command.body.defence_date}T00:00:00.000Z`),
            start_time_utc: start,
            end_time_utc: end,
            venue_location: command.body.venue_location,
            instructions_notes: command.body.instructions_notes,
            status: DefenceScheduleStatus.SCHEDULED,
            scheduled_by_coordinator_id: command.actor.userId,
          },
          select: SCHEDULE_SELECT,
        });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.DEFENCE_SCHEDULED,
            targetEntityType: "defence_schedules",
            targetEntityId: schedule.id,
            projectId: project.id,
            isConfidentialAcademicPayload: true,
            resultingState: this.snapshot(schedule),
          },
        );
        await this.notifyParticipants(tx, {
          scope,
          context,
          schedule,
          action: "SCHEDULED",
        });
        return serializeDefenceSchedule(
          schedule,
          context.institutionTimezone,
          warnings,
        );
      },
    );
  }

  // -----------------------------------------------------------------------
  // Reads (coordinator scope; IDs for PATCH/DELETE/complete)
  // -----------------------------------------------------------------------

  async listSchedules(
    command: ListDefenceSchedulesCommand,
  ): Promise<ListDefenceSchedulesResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const context = await this.loadContext(tx, scope);
        const rows = await tx.defence_schedules.findMany({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          orderBy: [{ start_time_utc: "asc" }, { id: "asc" }],
          select: SCHEDULE_SELECT,
        });
        return {
          items: rows.map((row) =>
            serializeDefenceSchedule(row, context.institutionTimezone),
          ),
        };
      },
    );
  }

  async getSchedule(
    command: GetDefenceScheduleCommand,
  ): Promise<GetDefenceScheduleResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const context = await this.loadContext(tx, scope);
        const schedule = await this.loadSchedule(tx, scope, command.scheduleId);
        return serializeDefenceSchedule(schedule, context.institutionTimezone);
      },
    );
  }

  // -----------------------------------------------------------------------
  // Reschedule (FR-167/FR-168, AC-F49-02)
  // -----------------------------------------------------------------------

  async updateSchedule(
    command: UpdateDefenceScheduleCommand,
  ): Promise<UpdateDefenceScheduleResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const existing = await this.loadSchedule(tx, scope, command.scheduleId);
        if (existing.status === DefenceScheduleStatus.COMPLETED) {
          throw stateConflict(
            "This defence has been completed; its schedule can no longer change (FR-167).",
          );
        }
        const project = await this.loadProject(tx, scope, existing.project_id);
        this.assertSchedulable(project);

        const next = {
          panelId:
            command.body.panel_id !== undefined
              ? command.body.panel_id
              : existing.panel_id,
          defenceDate:
            command.body.defence_date ??
            existing.defence_date.toISOString().slice(0, 10),
          start:
            command.body.start_time !== undefined
              ? new Date(command.body.start_time)
              : existing.start_time_utc,
          end:
            command.body.end_time !== undefined
              ? new Date(command.body.end_time)
              : existing.end_time_utc,
          venue: command.body.venue_location ?? existing.venue_location,
          instructions:
            command.body.instructions_notes !== undefined
              ? command.body.instructions_notes
              : existing.instructions_notes,
        };

        const unchanged =
          next.panelId === existing.panel_id &&
          next.defenceDate ===
            existing.defence_date.toISOString().slice(0, 10) &&
          next.start.getTime() === existing.start_time_utc.getTime() &&
          next.end.getTime() === existing.end_time_utc.getTime() &&
          next.venue === existing.venue_location &&
          next.instructions === existing.instructions_notes;
        if (unchanged) {
          // Identical PATCH: no-op — no status flip, audit or notice.
          return serializeDefenceSchedule(existing, context.institutionTimezone);
        }

        await this.assertPanelInScope(tx, scope, next.panelId);
        this.assertTiming(context, {
          defenceDate: next.defenceDate,
          start: next.start,
          end: next.end,
        });
        const warnings = await this.checkOverlap(tx, scope, {
          projectId: existing.project_id,
          panelId: next.panelId,
          start: next.start,
          end: next.end,
          venue: next.venue,
          excludeScheduleId: existing.id,
        });

        const schedule = await tx.defence_schedules.update({
          where: { id: existing.id },
          data: {
            panel_id: next.panelId,
            defence_date: new Date(`${next.defenceDate}T00:00:00.000Z`),
            start_time_utc: next.start,
            end_time_utc: next.end,
            venue_location: next.venue,
            instructions_notes: next.instructions,
            status: DefenceScheduleStatus.RESCHEDULED,
            scheduled_by_coordinator_id: command.actor.userId,
            updated_at: new Date(),
          },
          select: SCHEDULE_SELECT,
        });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.DEFENCE_RESCHEDULED,
            targetEntityType: "defence_schedules",
            targetEntityId: schedule.id,
            projectId: schedule.project_id,
            isConfidentialAcademicPayload: true,
            previousState: this.snapshot(existing),
            resultingState: this.snapshot(schedule),
          },
        );
        await this.notifyParticipants(tx, {
          scope,
          context,
          schedule,
          action: "RESCHEDULED",
        });
        return serializeDefenceSchedule(
          schedule,
          context.institutionTimezone,
          warnings,
        );
      },
    );
  }

  // -----------------------------------------------------------------------
  // Cancellation (decision 8: delete before completion)
  // -----------------------------------------------------------------------

  async deleteSchedule(
    command: DeleteDefenceScheduleCommand,
  ): Promise<DeleteDefenceScheduleResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const existing = await this.loadSchedule(tx, scope, command.scheduleId);
        if (existing.status === DefenceScheduleStatus.COMPLETED) {
          throw stateConflict(
            "This defence has been completed; its schedule cannot be cancelled.",
          );
        }
        const project = await this.loadProject(tx, scope, existing.project_id);
        if (this.resultsApprovedOrPublished(project)) {
          throw stateConflict(
            "Results for this project have been approved or published; the defence schedule can no longer be cancelled (FR-167).",
          );
        }

        await tx.defence_schedules.delete({ where: { id: existing.id } });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.DEFENCE_CANCELLED,
            targetEntityType: "defence_schedules",
            targetEntityId: existing.id,
            projectId: existing.project_id,
            isConfidentialAcademicPayload: true,
            previousState: this.snapshot(existing),
          },
        );
        await this.notifyParticipants(tx, {
          scope,
          context,
          schedule: existing,
          action: "CANCELLED",
        });
        return serializeDefenceSchedule(existing, context.institutionTimezone);
      },
    );
  }

  // -----------------------------------------------------------------------
  // Completion (decision 11)
  // -----------------------------------------------------------------------

  async completeSchedule(
    command: CompleteDefenceScheduleCommand,
  ): Promise<CompleteDefenceScheduleResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);
        const context = await this.loadContext(tx, scope);
        const existing = await this.loadSchedule(tx, scope, command.scheduleId);
        if (existing.status === DefenceScheduleStatus.COMPLETED) {
          // Idempotent: already completed — no audit, no notification.
          return serializeDefenceSchedule(existing, context.institutionTimezone);
        }
        if (new Date().getTime() < existing.start_time_utc.getTime()) {
          throw stateConflict(
            "This defence has not started yet; it cannot be marked completed before its scheduled start.",
          );
        }

        const schedule = await tx.defence_schedules.update({
          where: { id: existing.id },
          data: {
            status: DefenceScheduleStatus.COMPLETED,
            updated_at: new Date(),
          },
          select: SCHEDULE_SELECT,
        });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.DEFENCE_COMPLETED,
            targetEntityType: "defence_schedules",
            targetEntityId: schedule.id,
            projectId: schedule.project_id,
            isConfidentialAcademicPayload: true,
            previousState: this.snapshot(existing),
            resultingState: this.snapshot(schedule),
          },
        );
        await this.notifyParticipants(tx, {
          scope,
          context,
          schedule,
          action: "COMPLETED",
        });
        return serializeDefenceSchedule(schedule, context.institutionTimezone);
      },
    );
  }
}
