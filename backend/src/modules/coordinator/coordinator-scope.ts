import {
  AcademicEntityStatus,
  AcademicSessionStatus,
  RoleCode,
} from "@clario/shared-contracts";
import type { Request } from "express";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type {
  CoordinatorRequestScope,
  CoordinatorScope,
} from "./coordinator.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Coordinator scope loading and the Slice 4 write guard (Step 0 enabler).
 *
 * BR-03: a coordinator operates exactly one (Programme, Academic Session)
 * appointment scope at a time. The PEP already enforces the appointment
 * header against the session, but it does not assert the active role on
 * coordinator routes and its cached scope names/labels can go stale — so
 * the controller gate asserts `PROJECT_COORDINATOR` here, and services
 * re-load the appointment inside the tenant transaction to get the
 * authoritative programme/session and statuses. Programme/session are
 * never accepted from path or body.
 *
 * AC-F12-03 / FR-037: every Slice 4 write passes
 * {@link assertCoordinatorScopeWritable} (or
 * {@link assertProjectScopeWritable} for student/supervisor writes):
 * UPCOMING and ACTIVE sessions are writable (approved decision 5), CLOSED
 * is read-only, and the programme must be ACTIVE. Reads stay open in
 * closed sessions and archived programmes.
 */

function normalizeActorIp(ip: string | undefined): string | null {
  if (ip === undefined) {
    return null;
  }
  const first = ip.split(",")[0]?.trim();
  if (first === undefined || first.length === 0) {
    return null;
  }
  return first;
}

function scopeDenied(detail: string): AppError {
  return new AppError(ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE, detail);
}

/**
 * Controller gate for `/api/v1/coordinator/*`: the PEP has enforced
 * session, verified MFA (mandatory for coordinators), tenant, subscription
 * and confidentiality; this additionally requires the PROJECT_COORDINATOR
 * active role bound to one appointment, matching the tenant context the
 * PEP built. The returned appointment id is the only scope input services
 * may use — and they must still re-load it via {@link loadCoordinatorScope}.
 */
export function requireCoordinatorActor(req: Request): CoordinatorRequestScope {
  const context = req.tenantContext;
  const auth = req.authContext;
  if (context === undefined || auth === undefined) {
    throw new AppError(
      ERROR_CODES.UNAUTHORIZED_SESSION,
      "The request reached a coordinator handler without a policy enforcement context.",
    );
  }
  if (
    auth.activeRole !== RoleCode.PROJECT_COORDINATOR ||
    auth.institutionId === null ||
    auth.activeCoordinatorScope === null
  ) {
    throw scopeDenied(
      "Coordinator routes require an active PROJECT_COORDINATOR role bound to one appointment (BR-03).",
    );
  }
  const appointmentId = auth.activeCoordinatorScope.appointmentId;
  if (context.coordinatorAppointmentId !== appointmentId) {
    throw scopeDenied(
      "The session's coordinator appointment does not match the request scope (BR-03).",
    );
  }
  return {
    institutionId: auth.institutionId,
    tenantContext: context,
    actor: {
      userId: auth.userId,
      activeRole: auth.activeRole,
      ip: normalizeActorIp(req.ip),
    },
    appointmentId,
  };
}

/**
 * Re-loads the appointment inside the caller's tenant transaction and
 * returns the authoritative scope. A revoked, missing or other-user
 * appointment fails closed with `403 OUT_OF_ASSIGNMENT_SCOPE` even if a
 * stale session survived revocation (auth revalidation, FR-227, is the
 * backstop — this is the per-request guarantee). Cross-tenant appointment
 * ids are invisible under RLS and deny the same way.
 */
export async function loadCoordinatorScope(
  tx: Tx,
  input: {
    institutionId: string;
    appointmentId: string;
    coordinatorUserId: string;
  },
): Promise<CoordinatorScope> {
  const appointment = await tx.coordinator_appointments.findFirst({
    where: {
      id: input.appointmentId,
      institution_id: input.institutionId,
      user_id: input.coordinatorUserId,
      status: "ACTIVE",
    },
    select: {
      id: true,
      programme_id: true,
      academic_session_id: true,
    },
  });
  if (appointment === null) {
    throw scopeDenied(
      "The coordinator appointment bound to this session is no longer active (BR-03).",
    );
  }

  const programme = await tx.programmes.findFirst({
    where: {
      id: appointment.programme_id,
      institution_id: input.institutionId,
    },
    select: {
      id: true,
      name: true,
      code: true,
      status: true,
      department_id: true,
    },
  });
  const session = await tx.academic_sessions.findFirst({
    where: {
      id: appointment.academic_session_id,
      institution_id: input.institutionId,
    },
    select: { id: true, session_label: true, status: true },
  });
  if (programme === null || session === null) {
    // Referential integrity makes this unreachable in practice; fail closed
    // rather than fabricating scope from cached session values.
    throw scopeDenied(
      "The coordinator appointment scope cannot be resolved (BR-03).",
    );
  }

  return {
    institutionId: input.institutionId,
    appointmentId: appointment.id,
    coordinatorUserId: input.coordinatorUserId,
    programmeId: programme.id,
    programmeName: programme.name,
    programmeCode: programme.code,
    programmeStatus: programme.status as AcademicEntityStatus,
    departmentId: programme.department_id,
    academicSessionId: session.id,
    academicSessionLabel: session.session_label,
    academicSessionStatus: session.status as AcademicSessionStatus,
  };
}

/**
 * The shared Slice 4 write guard (AC-F12-03): CLOSED sessions are
 * read-only and archived programmes accept no new academic work. Both
 * denials are 409 state conflicts — the client supplied no programme or
 * session reference to validate; the bound scope itself is not writable.
 */
export function assertAcademicScopeWritable(input: {
  programmeStatus: AcademicEntityStatus;
  academicSessionStatus: AcademicSessionStatus;
}): void {
  if (input.academicSessionStatus === AcademicSessionStatus.CLOSED) {
    throw new AppError(
      ERROR_CODES.CLOSED_ACADEMIC_SESSION_READ_ONLY,
      "This academic session is CLOSED; its records are read-only (FR-037, AC-F12-03).",
    );
  }
  if (input.programmeStatus !== AcademicEntityStatus.ACTIVE) {
    throw new AppError(
      ERROR_CODES.PROGRAMME_ARCHIVED,
      "This programme is archived; no new project work can be recorded under it.",
    );
  }
}

/**
 * The tenant and appointment are the session's (BR-01/BR-03); the PEP-built
 * context must agree with the command, otherwise the request is denied
 * before any query. Shared by every coordinator service (Steps 1–6).
 */
export function assertCoordinatorCommand(command: {
  institutionId: string;
  appointmentId: string;
  tenantContext: {
    institutionId: string | null;
    isPlatformAdmin: boolean;
    coordinatorAppointmentId: string | null;
  };
}): void {
  if (
    command.tenantContext.isPlatformAdmin ||
    command.tenantContext.institutionId !== command.institutionId ||
    command.tenantContext.coordinatorAppointmentId !== command.appointmentId
  ) {
    throw scopeDenied(
      "Coordinator routes operate on the session's own tenant and appointment scope only (BR-01, BR-03).",
    );
  }
}

/** Write guard for coordinator-scoped mutations (Steps 1–3, 5–6). */
export function assertCoordinatorScopeWritable(scope: CoordinatorScope): void {
  assertAcademicScopeWritable(scope);
}

/**
 * Examination/results write guard (Slice 6 decision 20): the narrow
 * CLOSED-session carve-out. Examination, assessment and results work
 * legitimately postdates session close, so CLOSED sessions stay
 * writable for those surfaces only; archived programmes still block,
 * and every other Slice 5 write rule is unchanged. Use ONLY for
 * F-46–F-62 surfaces.
 */
export function assertExaminationScopeWritable(scope: CoordinatorScope): void {
  if (scope.programmeStatus !== AcademicEntityStatus.ACTIVE) {
    throw new AppError(
      ERROR_CODES.PROGRAMME_ARCHIVED,
      "This programme is archived; no examination or results work can be recorded under it.",
    );
  }
}
