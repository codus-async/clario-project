import {
  RoleCode,
  SupervisorEligibilityStatus,
  UserAccountStatus,
} from "@clario/shared-contracts";

import {
  Prisma,
  type role_code_enum,
  type supervisor_eligibility_enum,
} from "../../generated/prisma/client.js";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import { baseLogger } from "../../infrastructure/logging/logger.js";
import { COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import type { InstitutionDependencies } from "./deps.js";
import { acquireInstitutionLifecycleLock } from "./institution-capacity.js";
import type { InstitutionActor } from "./institution.types.js";
import {
  serializeCoordinatorAppointment,
  serializeSupervisorRecord,
  type CoordinatorAppointmentRow,
  type SupervisorRecordRow,
} from "./institution-assignment.serializer.js";
import type {
  CreateCoordinatorAppointmentCommand,
  CreateCoordinatorAppointmentResult,
  CreateSupervisorCommand,
  CreateSupervisorResult,
  ListCoordinatorAppointmentsCommand,
  ListCoordinatorAppointmentsResult,
  ListSupervisorsCommand,
  ListSupervisorsResult,
  RevokeCoordinatorAppointmentCommand,
  RevokeCoordinatorAppointmentResult,
  UpdateSupervisorCommand,
  UpdateSupervisorResult,
} from "./institution-assignment.types.js";

type Tx = Prisma.TransactionClient;

/**
 * F-15 coordinator appointments + F-16 supervisor records (REST §4.1
 * Module B, FR-049–FR-055) — the final Slice 3 step.
 *
 * Tenant from the session only (BR-01); appointments, supervisor records and
 * role assignments run under forced RLS in the tenant transaction, while
 * `users`/`user_sessions` are filtered by the session institution explicitly.
 * Every mutation takes the same per-institution lifecycle advisory lock as
 * F-13/F-14, so auto-grants here serialize against concurrent role
 * replacement and deactivation; the actor's IA assignment is re-checked
 * inside the lock. Audit in-transaction (BR-28); the appointment
 * notification leaves via the outbox (FR-051).
 *
 * Decisions where the baseline is silent:
 * - Multiple coordinators may share one (Programme, Session) (approved
 *   default); replacement is revoke + appoint, two audited actions. Only a
 *   duplicate ACTIVE appointment for the same user+pair is rejected.
 * - Revoking an appointment does not remove PROJECT_COORDINATOR: the role
 *   is retained until the IA removes it via F-14 (which the Step 4 guard
 *   unblocks once no active appointments remain); `mfa_required` is sticky.
 *   Already-revoked revoke is an idempotent no-op (no audit, no email —
 *   FR-052 specifies no revocation notification).
 * - Supervisor records require an ACTIVE non-student user, matching F-15's
 *   explicit ACTIVE rule and AC-F16-01's "Active staff user"; INVITED staff
 *   get the record after activation. Eligibility transitions are
 *   unrestricted; setting INACTIVE does not remove the Supervisor role
 *   (F-14 does, unblocked once INACTIVE), and returning to a non-INACTIVE
 *   status re-grants the role if it was removed meanwhile.
 * - FR-053 permitted supervision programmes: no model column, deferred;
 *   the strict boundary schema rejects the field instead of dropping it.
 *   AC-F16-02 assignment blocking is F-24 (Slice 4); here eligibility is
 *   stored and list-filterable.
 *
 * Session effects follow Step 4: a newly granted Coordinator role (or a
 * newly set `mfa_required`) revokes the target's sessions, because session
 * MFA state is cached at login. Revoking an appointment revokes sessions
 * bound to that appointment immediately; auth scope revalidation (FR-227)
 * is the backstop for any other coordinator session. A Supervisor grant is
 * a pure non-mandatory addition: picked up at next login, no revocation.
 */

/** Reason on sessions revoked by an appointment revocation (auth parity). */
const SCOPE_REVOKED_REASON = "SCOPE_REVOKED";
/** Reason on sessions revoked by a Coordinator auto-grant (F-14 parity). */
const ROLE_REVOKED_REASON = "ROLE_REVOKED";

const APPOINTMENT_SELECT = {
  id: true,
  institution_id: true,
  user_id: true,
  programme_id: true,
  academic_session_id: true,
  status: true,
  appointed_by_user_id: true,
  appointed_at: true,
  revoked_at: true,
  revocation_reason: true,
} as const;

const SUPERVISOR_SELECT = {
  id: true,
  institution_id: true,
  user_id: true,
  primary_department_id: true,
  academic_title: true,
  specialization_tags: true,
  eligibility_status: true,
  created_at: true,
  updated_at: true,
} as const;

const TARGET_USER_SELECT = {
  id: true,
  full_name: true,
  email: true,
  institutional_id_number: true,
  account_status: true,
  mfa_required: true,
} as const;

type TargetUser = {
  id: string;
  full_name: string;
  email: string;
  institutional_id_number: string | null;
  account_status: string;
  mfa_required: boolean;
};

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function assertTenantScope(command: {
  institutionId: string;
  tenantContext: { institutionId: string | null; isPlatformAdmin: boolean };
}): void {
  if (
    command.tenantContext.isPlatformAdmin ||
    command.tenantContext.institutionId !== command.institutionId
  ) {
    throw new AppError(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "Institution assignment routes operate on the session's own tenant only (BR-01).",
    );
  }
}

export interface InstitutionAssignmentServiceDeps {
  dependencies: InstitutionDependencies;
}

export class InstitutionAssignmentService {
  private readonly deps: InstitutionDependencies;

  constructor(deps: InstitutionAssignmentServiceDeps) {
    this.deps = deps.dependencies;
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------

  private async audit(
    tx: Tx,
    input: {
      institutionId: string;
      actor: InstitutionActor;
      actionCode: (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
      targetEntityType: string;
      targetEntityId: string;
      programmeId?: string | null;
      academicSessionId?: string | null;
      previousState?: Record<string, AuditStateSnapshot>;
      resultingState?: Record<string, AuditStateSnapshot>;
    },
  ): Promise<void> {
    await this.deps.auditWriter.appendAuditRecord(tx, {
      institutionId: input.institutionId,
      programmeId: input.programmeId ?? null,
      academicSessionId: input.academicSessionId ?? null,
      actorUserId: input.actor.userId,
      actorRole: input.actor.activeRole,
      actorIp: input.actor.ip,
      actionCode: input.actionCode,
      targetEntityType: input.targetEntityType,
      targetEntityId: input.targetEntityId,
      ...(input.previousState !== undefined
        ? { previousState: input.previousState }
        : {}),
      ...(input.resultingState !== undefined
        ? { resultingState: input.resultingState }
        : {}),
      outcome: "SUCCESS",
    });
  }

  /** Same lock as F-13/F-14: serializes lifecycle mutations per tenant. */
  private async acquireLifecycleLock(
    tx: Tx,
    institutionId: string,
  ): Promise<void> {
    await acquireInstitutionLifecycleLock(tx, institutionId);
  }

  /** Actor IA re-check inside the lock (concurrent demotion takes effect). */
  private async requireActiveActor(
    tx: Tx,
    institutionId: string,
    actor: InstitutionActor,
  ): Promise<void> {
    const assignment = await tx.user_role_assignments.findFirst({
      where: {
        institution_id: institutionId,
        user_id: actor.userId,
        role_code: RoleCode.INSTITUTIONAL_ADMIN as role_code_enum,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    const actorRow = await tx.users.findFirst({
      where: {
        id: actor.userId,
        institution_id: institutionId,
        is_platform_admin: false,
        account_status: UserAccountStatus.ACTIVE,
      },
      select: { id: true },
    });
    if (assignment === null || actorRow === null) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Coordinator/supervisor administration requires an active INSTITUTIONAL_ADMIN assignment (F-15/F-16).",
      );
    }
  }

  /**
   * Body-referenced target user: cross-tenant (or platform-admin) ids read
   * as a field validation error, never revealing another tenant's users.
   */
  private async requireTargetUser(
    tx: Tx,
    institutionId: string,
    userId: string,
  ): Promise<TargetUser> {
    const row = await tx.users.findFirst({
      where: {
        id: userId,
        institution_id: institutionId,
        is_platform_admin: false,
      },
      select: TARGET_USER_SELECT,
    });
    if (row === null) {
      throw validationError(
        "user_id",
        "user_id does not reference a user in this institution.",
      );
    }
    return row;
  }

  /** ACTIVE + non-student gate shared by F-15 (FR-049) and F-16 (AC-F16-01). */
  private async assertActiveNonStudent(
    tx: Tx,
    institutionId: string,
    target: TargetUser,
    feature: string,
  ): Promise<void> {
    if (target.account_status !== UserAccountStatus.ACTIVE) {
      throw validationError(
        "user_id",
        `Only an ACTIVE user can be appointed/recorded (${feature}); this user is ${target.account_status}.`,
      );
    }
    const studentAssignment = await tx.user_role_assignments.findFirst({
      where: {
        institution_id: institutionId,
        user_id: target.id,
        role_code: RoleCode.STUDENT as role_code_enum,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    if (studentAssignment !== null) {
      throw validationError(
        "user_id",
        `A STUDENT cannot hold this assignment (${feature}, FR-046).`,
      );
    }
  }

  /**
   * Ensures an ACTIVE role assignment, reactivating the archived row when
   * one exists (Step 4 history semantics). Returns true when newly granted.
   */
  private async ensureRole(
    tx: Tx,
    input: {
      institutionId: string;
      userId: string;
      role: RoleCode;
      actorUserId: string;
      now: Date;
    },
  ): Promise<boolean> {
    const existing = await tx.user_role_assignments.findFirst({
      where: {
        institution_id: input.institutionId,
        user_id: input.userId,
        role_code: input.role as role_code_enum,
      },
      select: { id: true, status: true },
    });
    if (existing !== null && existing.status === "ACTIVE") {
      return false;
    }
    if (existing !== null) {
      await tx.user_role_assignments.update({
        where: { id: existing.id },
        data: {
          status: "ACTIVE",
          assigned_by_user_id: input.actorUserId,
          assigned_at: input.now,
          revoked_at: null,
        },
      });
    } else {
      await tx.user_role_assignments.create({
        data: {
          institution_id: input.institutionId,
          user_id: input.userId,
          role_code: input.role as role_code_enum,
          assigned_by_user_id: input.actorUserId,
          assigned_at: input.now,
        },
      });
    }
    return true;
  }

  /** Revokes all live DB sessions for a user; returns their ids for Redis. */
  private async revokeUserSessions(
    tx: Tx,
    userId: string,
    reason: string,
  ): Promise<string[]> {
    const sessions = await tx.user_sessions.findMany({
      where: { user_id: userId, is_revoked: false },
      select: { id: true },
    });
    const ids = sessions.map((session) => session.id);
    if (ids.length > 0) {
      await tx.user_sessions.updateMany({
        where: { user_id: userId, is_revoked: false },
        data: { is_revoked: true, revoked_reason: reason },
      });
    }
    return ids;
  }

  private async dropRuntimeSessionState(
    sessionIds: string[],
  ): Promise<void> {
    for (const sessionId of sessionIds) {
      try {
        await this.deps.sessionStore.delete(sessionId);
      } catch (error) {
        baseLogger.warn(
          { err: error, module: "institution" },
          "Failed to delete runtime session state after session revocation",
        );
      }
    }
  }

  private async appointmentWire(
    tx: Tx,
    institutionId: string,
    row: CoordinatorAppointmentRow,
    coordinatorRoleGranted: boolean,
  ) {
    const [user, programme, session] = await Promise.all([
      tx.users.findFirst({
        where: { id: row.user_id, institution_id: institutionId },
        select: { full_name: true, email: true, mfa_required: true },
      }),
      tx.programmes.findFirst({
        where: { id: row.programme_id, institution_id: institutionId },
        select: { name: true, code: true },
      }),
      tx.academic_sessions.findFirst({
        where: {
          id: row.academic_session_id,
          institution_id: institutionId,
        },
        select: { session_label: true },
      }),
    ]);
    return serializeCoordinatorAppointment(row, {
      userFullName: user?.full_name ?? "",
      userEmail: user?.email ?? "",
      programmeName: programme?.name ?? "",
      programmeCode: programme?.code ?? "",
      academicSessionLabel: session?.session_label ?? "",
      coordinatorRoleGranted,
      mfaRequired: user?.mfa_required ?? false,
    });
  }

  private async supervisorWire(
    tx: Tx,
    institutionId: string,
    row: SupervisorRecordRow,
    supervisorRoleGranted: boolean,
  ) {
    const [user, department, activeCount] = await Promise.all([
      tx.users.findFirst({
        where: { id: row.user_id, institution_id: institutionId },
        select: {
          full_name: true,
          email: true,
          institutional_id_number: true,
        },
      }),
      tx.departments.findFirst({
        where: { id: row.primary_department_id, institution_id: institutionId },
        select: { name: true },
      }),
      tx.project_supervision_history.count({
        where: {
          institution_id: institutionId,
          supervisor_record_id: row.id,
          assignment_status: "ACTIVE",
        },
      }),
    ]);
    return serializeSupervisorRecord(row, {
      fullName: user?.full_name ?? "",
      email: user?.email ?? "",
      institutionalIdNumber: user?.institutional_id_number ?? "",
      primaryDepartmentName: department?.name ?? "",
      activeAssignedProjectsCount: activeCount,
      supervisorRoleGranted,
    });
  }

  // -------------------------------------------------------------------------
  // Coordinator appointments (F-15, FR-049–FR-052)
  // -------------------------------------------------------------------------

  async listCoordinatorAppointments(
    command: ListCoordinatorAppointmentsCommand,
  ): Promise<ListCoordinatorAppointmentsResult> {
    assertTenantScope(command);
    const { institutionId, query } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const filters: Prisma.coordinator_appointmentsWhereInput[] = [
          { institution_id: institutionId },
        ];
        if (query.programme_id !== undefined) {
          filters.push({ programme_id: query.programme_id });
        }
        if (query.academic_session_id !== undefined) {
          filters.push({ academic_session_id: query.academic_session_id });
        }
        if (query.user_id !== undefined) {
          filters.push({ user_id: query.user_id });
        }
        if (query.status !== undefined) {
          filters.push({ status: query.status });
        }
        if (query.cursor !== undefined) {
          const cursorRow = await tx.coordinator_appointments.findFirst({
            where: { id: query.cursor, institution_id: institutionId },
            select: { id: true, appointed_at: true },
          });
          if (cursorRow === null) {
            throw validationError(
              "cursor",
              "cursor does not reference an appointment in this institution.",
            );
          }
          filters.push({
            OR: [
              { appointed_at: { lt: cursorRow.appointed_at } },
              {
                appointed_at: cursorRow.appointed_at,
                id: { lt: cursorRow.id },
              },
            ],
          });
        }
        const rows = await tx.coordinator_appointments.findMany({
          where: { AND: filters },
          orderBy: [{ appointed_at: "desc" }, { id: "desc" }],
          take: query.limit + 1,
          select: APPOINTMENT_SELECT,
        });
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const items = [];
        for (const row of page) {
          items.push(
            await this.appointmentWire(tx, institutionId, row, false),
          );
        }
        const last = page.at(-1) ?? null;
        return {
          items,
          next_cursor: hasMore && last !== null ? last.id : null,
          has_more: hasMore,
          limit: query.limit,
        };
      },
    );
  }

  async createCoordinatorAppointment(
    command: CreateCoordinatorAppointmentCommand,
  ): Promise<CreateCoordinatorAppointmentResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;

    const { wire, revokedSessionIds } =
      await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          await this.requireActiveActor(tx, institutionId, actor);

          const target = await this.requireTargetUser(
            tx,
            institutionId,
            body.user_id,
          );
          await this.assertActiveNonStudent(
            tx,
            institutionId,
            target,
            "F-15",
          );

          const programme = await tx.programmes.findFirst({
            where: { id: body.programme_id, institution_id: institutionId },
            select: { id: true, name: true, code: true, status: true },
          });
          if (programme === null) {
            throw validationError(
              "programme_id",
              "programme_id does not reference a programme in this institution.",
            );
          }
          if (programme.status !== "ACTIVE") {
            throw validationError(
              "programme_id",
              "programme_id references an archived programme (FR-049).",
            );
          }

          const session = await tx.academic_sessions.findFirst({
            where: {
              id: body.academic_session_id,
              institution_id: institutionId,
            },
            select: { id: true, session_label: true, status: true },
          });
          if (session === null) {
            throw validationError(
              "academic_session_id",
              "academic_session_id does not reference an academic session in this institution.",
            );
          }
          if (session.status === "CLOSED") {
            throw validationError(
              "academic_session_id",
              "academic_session_id references a CLOSED session; appointments require an UPCOMING or ACTIVE session (FR-049).",
            );
          }

          const duplicate = await tx.coordinator_appointments.findFirst({
            where: {
              institution_id: institutionId,
              user_id: body.user_id,
              programme_id: body.programme_id,
              academic_session_id: body.academic_session_id,
              status: "ACTIVE",
            },
            select: { id: true },
          });
          if (duplicate !== null) {
            throw validationError(
              "user_id",
              "This user already holds an active coordinator appointment for this programme and session (FR-050).",
            );
          }

          const now = new Date();
          const appointment = await tx.coordinator_appointments.create({
            data: {
              institution_id: institutionId,
              user_id: body.user_id,
              programme_id: body.programme_id,
              academic_session_id: body.academic_session_id,
              appointed_by_user_id: actor.userId,
              appointed_at: now,
            },
            select: APPOINTMENT_SELECT,
          });

          // FR-051: auto-grant the role + mandatory MFA in the same
          // transaction; a newly granted mandatory role (or newly set flag)
          // revokes live sessions exactly as an F-14 grant does.
          const roleGranted = await this.ensureRole(tx, {
            institutionId,
            userId: body.user_id,
            role: RoleCode.PROJECT_COORDINATOR,
            actorUserId: actor.userId,
            now,
          });
          const mfaNewlyRequired = !target.mfa_required;
          if (mfaNewlyRequired) {
            await tx.users.update({
              where: { id: body.user_id },
              data: { mfa_required: true, updated_at: now },
            });
          }
          let revokedSessionIds: string[] = [];
          if (roleGranted || mfaNewlyRequired) {
            revokedSessionIds = await this.revokeUserSessions(
              tx,
              body.user_id,
              ROLE_REVOKED_REASON,
            );
          }

          const institution = await tx.institutions.findUnique({
            where: { id: institutionId },
            select: { name: true },
          });
          await tx.transactional_outbox_events.create({
            data: {
              institution_id: institutionId,
              event_type: COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
              aggregate_type: "coordinator_appointment",
              aggregate_id: appointment.id,
              payload_jsonb: {
                institution_id: institutionId,
                institution_name: institution?.name ?? "",
                email: target.email,
                full_name: target.full_name,
                programme_name: programme.name,
                programme_code: programme.code,
                academic_session_label: session.session_label,
              } satisfies Prisma.InputJsonObject,
            },
          });

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.COORDINATOR_APPOINTED,
            targetEntityType: "coordinator_appointments",
            targetEntityId: appointment.id,
            programmeId: body.programme_id,
            academicSessionId: body.academic_session_id,
            resultingState: {
              user_id: body.user_id,
              programme_id: body.programme_id,
              academic_session_id: body.academic_session_id,
              status: appointment.status,
              coordinator_role_granted: roleGranted,
              mfa_required: true,
              revoked_session_count: revokedSessionIds.length,
            },
          });

          return {
            wire: await this.appointmentWire(
              tx,
              institutionId,
              appointment,
              roleGranted,
            ),
            revokedSessionIds,
          };
        },
      );

    await this.dropRuntimeSessionState(revokedSessionIds);
    return wire;
  }

  async revokeCoordinatorAppointment(
    command: RevokeCoordinatorAppointmentCommand,
  ): Promise<RevokeCoordinatorAppointmentResult> {
    assertTenantScope(command);
    const { institutionId, actor, appointmentId, body } = command;

    const { wire, revokedSessionIds } =
      await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          await this.requireActiveActor(tx, institutionId, actor);

          const existing = await tx.coordinator_appointments.findFirst({
            where: { id: appointmentId, institution_id: institutionId },
            select: APPOINTMENT_SELECT,
          });
          if (existing === null) {
            throw new AppError(
              ERROR_CODES.RESOURCE_NOT_FOUND,
              "Coordinator appointment not found.",
            );
          }
          if (existing.status !== "ACTIVE") {
            // Idempotent: already revoked — no audit, no session churn.
            return {
              wire: await this.appointmentWire(
                tx,
                institutionId,
                existing,
                false,
              ),
              revokedSessionIds: [] as string[],
            };
          }

          const now = new Date();
          const updated = await tx.coordinator_appointments.update({
            where: { id: appointmentId },
            data: {
              status: "ARCHIVED",
              revoked_at: now,
              revocation_reason: body.revocation_reason ?? null,
            },
            select: APPOINTMENT_SELECT,
          });

          // Immediate scope loss (FR-052): sessions bound to this
          // appointment die now; sessions bound to the user's other
          // appointments are untouched. The Coordinator role itself is
          // retained until removed via F-14.
          const boundSessions = await tx.user_sessions.findMany({
            where: {
              user_id: existing.user_id,
              active_coordinator_appointment_id: appointmentId,
              is_revoked: false,
            },
            select: { id: true },
          });
          const revokedSessionIds = boundSessions.map(
            (session) => session.id,
          );
          if (revokedSessionIds.length > 0) {
            await tx.user_sessions.updateMany({
              where: { id: { in: revokedSessionIds } },
              data: {
                is_revoked: true,
                revoked_reason: SCOPE_REVOKED_REASON,
              },
            });
          }

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.COORDINATOR_APPOINTMENT_REVOKED,
            targetEntityType: "coordinator_appointments",
            targetEntityId: appointmentId,
            programmeId: existing.programme_id,
            academicSessionId: existing.academic_session_id,
            previousState: {
              user_id: existing.user_id,
              programme_id: existing.programme_id,
              academic_session_id: existing.academic_session_id,
              status: existing.status,
            },
            resultingState: {
              user_id: existing.user_id,
              programme_id: existing.programme_id,
              academic_session_id: existing.academic_session_id,
              status: updated.status,
              revocation_reason: updated.revocation_reason,
              revoked_session_count: revokedSessionIds.length,
            },
          });

          return {
            wire: await this.appointmentWire(
              tx,
              institutionId,
              updated,
              false,
            ),
            revokedSessionIds,
          };
        },
      );

    await this.dropRuntimeSessionState(revokedSessionIds);
    return wire;
  }

  // -------------------------------------------------------------------------
  // Supervisor records (F-16, FR-053–FR-055)
  // -------------------------------------------------------------------------

  async listSupervisors(
    command: ListSupervisorsCommand,
  ): Promise<ListSupervisorsResult> {
    assertTenantScope(command);
    const { institutionId, query } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const filters: Prisma.supervisor_recordsWhereInput[] = [
          { institution_id: institutionId },
        ];
        if (query.eligibility_status !== undefined) {
          filters.push({
            eligibility_status:
              query.eligibility_status as supervisor_eligibility_enum,
          });
        }
        if (query.department_id !== undefined) {
          filters.push({ primary_department_id: query.department_id });
        }
        if (query.user_id !== undefined) {
          filters.push({ user_id: query.user_id });
        }
        if (query.cursor !== undefined) {
          const cursorRow = await tx.supervisor_records.findFirst({
            where: { id: query.cursor, institution_id: institutionId },
            select: { id: true, created_at: true },
          });
          if (cursorRow === null) {
            throw validationError(
              "cursor",
              "cursor does not reference a supervisor record in this institution.",
            );
          }
          filters.push({
            OR: [
              { created_at: { gt: cursorRow.created_at } },
              { created_at: cursorRow.created_at, id: { gt: cursorRow.id } },
            ],
          });
        }
        const rows = await tx.supervisor_records.findMany({
          where: { AND: filters },
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          take: query.limit + 1,
          select: SUPERVISOR_SELECT,
        });
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const items = [];
        for (const row of page) {
          items.push(await this.supervisorWire(tx, institutionId, row, false));
        }
        const last = page.at(-1) ?? null;
        return {
          items,
          next_cursor: hasMore && last !== null ? last.id : null,
          has_more: hasMore,
          limit: query.limit,
        };
      },
    );
  }

  private async assertDepartmentUsable(
    tx: Tx,
    institutionId: string,
    departmentId: string,
  ): Promise<void> {
    const department = await tx.departments.findFirst({
      where: { id: departmentId, institution_id: institutionId },
      select: { status: true },
    });
    if (department === null) {
      throw validationError(
        "primary_department_id",
        "primary_department_id does not reference a department in this institution.",
      );
    }
    if (department.status !== "ACTIVE") {
      throw validationError(
        "primary_department_id",
        "primary_department_id references an archived department.",
      );
    }
  }

  async createSupervisor(
    command: CreateSupervisorCommand,
  ): Promise<CreateSupervisorResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;

    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await this.acquireLifecycleLock(tx, institutionId);
        await this.requireActiveActor(tx, institutionId, actor);

        const target = await this.requireTargetUser(
          tx,
          institutionId,
          body.user_id,
        );
        await this.assertActiveNonStudent(tx, institutionId, target, "F-16");
        await this.assertDepartmentUsable(
          tx,
          institutionId,
          body.primary_department_id,
        );

        const existing = await tx.supervisor_records.findFirst({
          where: { institution_id: institutionId, user_id: body.user_id },
          select: { id: true },
        });
        if (existing !== null) {
          throw validationError(
            "user_id",
            "This user already has a supervisor record in this institution; update it with PATCH (FR-053).",
          );
        }

        const now = new Date();
        const record = await tx.supervisor_records.create({
          data: {
            institution_id: institutionId,
            user_id: body.user_id,
            primary_department_id: body.primary_department_id,
            academic_title: body.academic_title,
            specialization_tags: body.specialization_tags,
            eligibility_status:
              body.eligibility_status as supervisor_eligibility_enum,
          },
          select: SUPERVISOR_SELECT,
        });

        // FR-054: ensure the Supervisor role (non-mandatory addition — no
        // session revocation; picked up at next login, Step 4 rule).
        const roleGranted = await this.ensureRole(tx, {
          institutionId,
          userId: body.user_id,
          role: RoleCode.PROJECT_SUPERVISOR,
          actorUserId: actor.userId,
          now,
        });

        await this.audit(tx, {
          institutionId,
          actor,
          actionCode: AUDIT_ACTIONS.SUPERVISOR_RECORD_CREATED,
          targetEntityType: "supervisor_records",
          targetEntityId: record.id,
          resultingState: {
            user_id: body.user_id,
            academic_title: record.academic_title,
            primary_department_id: record.primary_department_id,
            specialization_tags: [...record.specialization_tags],
            eligibility_status: record.eligibility_status,
            supervisor_role_granted: roleGranted,
          },
        });

        return this.supervisorWire(tx, institutionId, record, roleGranted);
      },
    );
  }

  async updateSupervisor(
    command: UpdateSupervisorCommand,
  ): Promise<UpdateSupervisorResult> {
    assertTenantScope(command);
    const { institutionId, actor, supervisorRecordId, body } = command;

    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await this.acquireLifecycleLock(tx, institutionId);
        await this.requireActiveActor(tx, institutionId, actor);

        const existing = await tx.supervisor_records.findFirst({
          where: { id: supervisorRecordId, institution_id: institutionId },
          select: SUPERVISOR_SELECT,
        });
        if (existing === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Supervisor record not found.",
          );
        }
        if (body.primary_department_id !== undefined) {
          await this.assertDepartmentUsable(
            tx,
            institutionId,
            body.primary_department_id,
          );
        }

        const next = {
          academic_title: body.academic_title ?? existing.academic_title,
          primary_department_id:
            body.primary_department_id ?? existing.primary_department_id,
          specialization_tags:
            body.specialization_tags ?? existing.specialization_tags,
          eligibility_status:
            body.eligibility_status ?? existing.eligibility_status,
        };
        const unchanged =
          next.academic_title === existing.academic_title &&
          next.primary_department_id === existing.primary_department_id &&
          next.eligibility_status === existing.eligibility_status &&
          next.specialization_tags.length ===
            existing.specialization_tags.length &&
          next.specialization_tags.every(
            (tag, index) => tag === existing.specialization_tags[index],
          );

        const now = new Date();
        // Returning to (or remaining in) a non-INACTIVE status ensures the
        // Supervisor role: re-grant after removal while INACTIVE (Step 4
        // contract) and self-heal any legacy gap. INACTIVE never removes
        // the role here — that is an explicit F-14 decision.
        let roleGranted = false;
        if (next.eligibility_status !== SupervisorEligibilityStatus.INACTIVE) {
          roleGranted = await this.ensureRole(tx, {
            institutionId,
            userId: existing.user_id,
            role: RoleCode.PROJECT_SUPERVISOR,
            actorUserId: actor.userId,
            now,
          });
        }

        if (unchanged && !roleGranted) {
          return this.supervisorWire(tx, institutionId, existing, false);
        }

        const updated = unchanged
          ? existing
          : await tx.supervisor_records.update({
              where: { id: supervisorRecordId },
              data: {
                academic_title: next.academic_title,
                primary_department_id: next.primary_department_id,
                specialization_tags: next.specialization_tags,
                eligibility_status:
                  next.eligibility_status as supervisor_eligibility_enum,
                updated_at: now,
              },
              select: SUPERVISOR_SELECT,
            });

        await this.audit(tx, {
          institutionId,
          actor,
          actionCode: AUDIT_ACTIONS.SUPERVISOR_RECORD_UPDATED,
          targetEntityType: "supervisor_records",
          targetEntityId: supervisorRecordId,
          previousState: {
            user_id: existing.user_id,
            academic_title: existing.academic_title,
            primary_department_id: existing.primary_department_id,
            specialization_tags: [...existing.specialization_tags],
            eligibility_status: existing.eligibility_status,
          },
          resultingState: {
            user_id: existing.user_id,
            academic_title: updated.academic_title,
            primary_department_id: updated.primary_department_id,
            specialization_tags: [...updated.specialization_tags],
            eligibility_status: updated.eligibility_status,
            supervisor_role_granted: roleGranted,
          },
        });

        return this.supervisorWire(tx, institutionId, updated, roleGranted);
      },
    );
  }
}
