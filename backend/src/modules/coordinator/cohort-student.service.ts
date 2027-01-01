import {
  GuardianConsentStatus,
  RoleCode,
  StudentCohortStatus,
  UserAccountStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  Prisma,
  type guardian_consent_status_enum,
  type project_arrangement_enum,
  type student_cohort_status_enum,
  type topic_proposal_status_enum,
} from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import {
  COHORT_REGISTRATION_NOTIFICATION_EVENT,
  INSTITUTIONAL_USER_INVITATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import {
  generateSingleUseToken,
  hashSingleUseToken,
} from "../auth/auth.token.js";
import {
  acquireInstitutionLifecycleLock,
  institutionCapacityExceeded,
  readInstitutionUserCapacity,
} from "../institution/institution-capacity.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type {
  CoordinatorActor,
  CoordinatorScope,
} from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import {
  serializeCohortStudent,
  type CohortStudentDerived,
  type CohortStudentRow,
  type CohortStudentWire,
} from "./cohort-student.serializer.js";
import type {
  ListCohortStudentsCommand,
  ListCohortStudentsResult,
  RegisterCohortStudentCommand,
  RegisterCohortStudentResult,
  RemoveCohortStudentCommand,
  RemoveCohortStudentResult,
  UpdateCohortStudentCommand,
  UpdateCohortStudentResult,
} from "./cohort-student.types.js";
import type {
  RegisterExistingCohortStudentBody,
  RegisterNewCohortStudentBody,
} from "./schemas/cohort-students.schemas.js";

type Tx = Prisma.TransactionClient;

/**
 * F-19 cohort registration (REST Module C, FR-059–FR-062), Slice 4 Step 1.
 *
 * The coordinator's (Programme, Session) scope comes from the session-bound
 * appointment re-loaded in-transaction (BR-03) — never from path/body, so
 * registering into another programme is not expressible (AC-F19-03); the
 * PEP additionally classifies the whole `/coordinator` prefix confidential
 * (IA/PA denied, F-18). Writes pass the Step 0 guard: UPCOMING + ACTIVE
 * sessions writable, CLOSED read-only (AC-F12-03, approved decision 5),
 * programme must be ACTIVE. Reads stay open in closed sessions.
 *
 * Two registration paths (FR-059): select an existing STUDENT user
 * (INVITED allowed, DEACTIVATED rejected — approved decision 15; consumes
 * no capacity; matriculation number is the user's institutional ID), or
 * enter a new student record, which reuses the F-13 machinery in this
 * transaction: INVITED user, STUDENT role only, primary department = the
 * programme's department, matriculation = institutional ID, capacity gate
 * (ACTIVE+INVITED, FR-039), global email uniqueness, invitation outbox.
 * Duplicate registration in the same Programme+Session is rejected
 * (FR-060, DB uniques as backstop); the same student in a different
 * programme/session is allowed (OD-03). Every mutation is audited
 * in-transaction (BR-28) with IDs/status only, and the cohort
 * notification (FR-061) leaves through the outbox — email-only, no in-app
 * rows (approved decision 13). Registration records the F-28 workspace
 * entitlement; the workspace itself is Slice 5.
 *
 * PATCH corrects the matriculation number (keeping the user's
 * institutional ID in sync atomically); removal hard-deletes an
 * unallocated, never-submitted registration only (no WITHDRAWN enum; the
 * user account is untouched). Both are documented deviations from REST,
 * which specifies neither endpoint (approved decision 4). Bulk CSV import
 * is Step 2; allocation/groups/topics/supervisor assignment are Steps
 * 3–5 — none of that is built here.
 */

/** Invitation lifetime, matching F-13 (FR-040). */
const INVITATION_TTL_MS = 72 * 60 * 60 * 1000;

const REGISTRATION_SELECT = {
  id: true,
  institution_id: true,
  programme_id: true,
  academic_session_id: true,
  student_user_id: true,
  matriculation_number: true,
  cohort_status: true,
  arrangement_type: true,
  project_id: true,
  group_id: true,
  registered_by_coordinator_id: true,
  created_at: true,
  updated_at: true,
} as const;

const STUDENT_USER_SELECT = {
  id: true,
  full_name: true,
  email: true,
  institutional_id_number: true,
  account_status: true,
} as const;

interface StudentUserRow {
  id: string;
  full_name: string;
  email: string;
  institutional_id_number: string | null;
  account_status: string;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function registrationNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Cohort registration not found.",
  );
}

function duplicateRegistration(): AppError {
  return validationError(
    "student_user_id",
    "This student is already registered in this programme and academic session cohort (FR-060).",
  );
}

function matriculationInCohort(): AppError {
  return validationError(
    "matriculation_number",
    "A student with this matriculation number is already registered in this programme and academic session cohort (FR-060).",
  );
}

function emailInUse(): AppError {
  return validationError(
    "email",
    "An account with this email already exists.",
  );
}

function matriculationInUse(): AppError {
  return validationError(
    "matriculation_number",
    "A user with this matriculation number already exists in the institution.",
  );
}

/**
 * The tenant and appointment are the session's (BR-01/BR-03); the PEP-built
 * context must agree, otherwise the request is denied before any query.
 */
function assertCoordinatorCommand(command: {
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
    throw new AppError(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "Coordinator routes operate on the session's own tenant and appointment scope only (BR-01, BR-03).",
    );
  }
}

/** Collects every diagnostic string a `P2002` may carry (F-13 precedent). */
function uniqueViolationHaystack(
  error: Prisma.PrismaClientKnownRequestError,
): string {
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const driverAdapterError = meta["driverAdapterError"] as
    | Record<string, unknown>
    | undefined;
  const cause = driverAdapterError?.["cause"] as
    | Record<string, unknown>
    | undefined;
  const rawTarget = meta["target"];
  const target = Array.isArray(rawTarget)
    ? rawTarget.map(String).join(",")
    : String(rawTarget ?? "");
  return [target, String(cause?.["originalMessage"] ?? ""), error.message]
    .join(" ")
    .toLowerCase();
}

/**
 * Backstop for the service-level uniqueness pre-checks (all run under the
 * lifecycle lock, so this only fires for a writer outside it): DB citext
 * uniques map to the same field errors.
 */
function uniqueViolationToFieldError(error: unknown): AppError | null {
  if (
    !(
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
  ) {
    return null;
  }
  const haystack = uniqueViolationHaystack(error);
  if (haystack.includes("student_project_registrations")) {
    return haystack.includes("matriculation")
      ? matriculationInCohort()
      : duplicateRegistration();
  }
  if (
    haystack.includes("institutional_id") ||
    haystack.includes("idx_users_tenant_inst_id")
  ) {
    return matriculationInUse();
  }
  if (haystack.includes("email")) {
    return emailInUse();
  }
  return null;
}

function registrationSnapshot(
  row: CohortStudentRow,
): Record<string, AuditStateSnapshot> {
  return {
    student_user_id: row.student_user_id,
    cohort_status: row.cohort_status,
    arrangement_type: row.arrangement_type,
    project_id: row.project_id,
    group_id: row.group_id,
  };
}

interface GuardianState {
  isUnder18: boolean;
  guardianName: string | null;
  guardianEmail: string | null;
  guardianConsentStatus: GuardianConsentStatus;
}

/** Guardian-consent consistency, identical to F-13 (FR-041, OD-22). */
function resolveGuardianState(input: {
  isUnder18: boolean;
  guardianName: string | null;
  guardianEmail: string | null;
  guardianConsentStatus: GuardianConsentStatus | undefined;
}): GuardianState {
  if (!input.isUnder18) {
    if (
      input.guardianConsentStatus !== undefined &&
      input.guardianConsentStatus !== GuardianConsentStatus.NOT_REQUIRED_ADULT
    ) {
      throw validationError(
        "guardian_consent_status",
        "guardian_consent_status must be NOT_REQUIRED_ADULT when is_under_18 is false.",
      );
    }
    if (input.guardianName !== null) {
      throw validationError(
        "guardian_name",
        "guardian_name is only recorded for under-18 users (FR-041).",
      );
    }
    if (input.guardianEmail !== null) {
      throw validationError(
        "guardian_email",
        "guardian_email is only recorded for under-18 users (FR-041).",
      );
    }
    return {
      isUnder18: false,
      guardianName: null,
      guardianEmail: null,
      guardianConsentStatus: GuardianConsentStatus.NOT_REQUIRED_ADULT,
    };
  }
  const consent =
    input.guardianConsentStatus ??
    GuardianConsentStatus.PENDING_VERIFICATION;
  if (consent === GuardianConsentStatus.NOT_REQUIRED_ADULT) {
    throw validationError(
      "guardian_consent_status",
      "guardian_consent_status cannot be NOT_REQUIRED_ADULT when is_under_18 is true (FR-041).",
    );
  }
  return {
    isUnder18: true,
    guardianName: input.guardianName,
    guardianEmail: input.guardianEmail,
    guardianConsentStatus: consent,
  };
}

export interface CohortStudentServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class CohortStudentService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: CohortStudentServiceDeps) {
    this.deps = deps.dependencies;
  }

  /** Serializes writers of one email across tenants (F-13 precedent). */
  private async acquireEmailLock(tx: Tx, email: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`clario:user-email:${email.toLowerCase()}`}))`;
  }

  private async loadScope(
    tx: Tx,
    command: {
      institutionId: string;
      appointmentId: string;
      actor: CoordinatorActor;
    },
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async requireInstitutionName(
    tx: Tx,
    institutionId: string,
  ): Promise<string> {
    const row = await tx.institutions.findUnique({
      where: { id: institutionId },
      select: { name: true },
    });
    if (row === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Institution not found.",
      );
    }
    return row.name;
  }

  /**
   * Derived roster fields for a page of registrations: student identity,
   * group code + designated-submitter flag (Step 3 populates), assigned
   * supervisor name via the ACTIVE supervision-history row (Step 5
   * populates — never the denormalized project pointer).
   */
  private async deriveRows(
    tx: Tx,
    institutionId: string,
    rows: CohortStudentRow[],
  ): Promise<CohortStudentWire[]> {
    if (rows.length === 0) {
      return [];
    }
    const studentIds = [...new Set(rows.map((row) => row.student_user_id))];
    const groupIds = [
      ...new Set(
        rows.map((row) => row.group_id).filter((id): id is string => id !== null),
      ),
    ];
    const projectIds = [
      ...new Set(
        rows
          .map((row) => row.project_id)
          .filter((id): id is string => id !== null),
      ),
    ];

    const students = await tx.users.findMany({
      where: { id: { in: studentIds }, institution_id: institutionId },
      select: STUDENT_USER_SELECT,
    });
    const studentById = new Map(students.map((row) => [row.id, row]));

    const groups =
      groupIds.length === 0
        ? []
        : await tx.project_groups.findMany({
            where: { id: { in: groupIds }, institution_id: institutionId },
            select: { id: true, group_code: true },
          });
    const groupCodeById = new Map(groups.map((row) => [row.id, row.group_code]));

    const members = await tx.project_group_members.findMany({
      where: {
        institution_id: institutionId,
        student_registration_id: { in: rows.map((row) => row.id) },
        member_status: "ACTIVE",
      },
      select: { student_registration_id: true, is_designated_submitter: true },
    });
    const submitterByRegistration = new Map(
      members.map((row) => [
        row.student_registration_id,
        row.is_designated_submitter,
      ]),
    );

    const assignments =
      projectIds.length === 0
        ? []
        : await tx.project_supervision_history.findMany({
            where: {
              institution_id: institutionId,
              project_id: { in: projectIds },
              assignment_status: "ACTIVE",
            },
            select: { project_id: true, supervisor_user_id: true },
          });
    const supervisorIds = [
      ...new Set(assignments.map((row) => row.supervisor_user_id)),
    ];
    const supervisors =
      supervisorIds.length === 0
        ? []
        : await tx.users.findMany({
            where: { id: { in: supervisorIds }, institution_id: institutionId },
            select: { id: true, full_name: true },
          });
    const supervisorNameById = new Map(
      supervisors.map((row) => [row.id, row.full_name]),
    );
    const supervisorNameByProject = new Map(
      assignments.map((row) => [
        row.project_id,
        supervisorNameById.get(row.supervisor_user_id) ?? null,
      ]),
    );

    return rows.map((row) => {
      const student = studentById.get(row.student_user_id);
      const derived: CohortStudentDerived = {
        fullName: student?.full_name ?? "",
        email: student?.email ?? "",
        studentAccountStatus: (student?.account_status ??
          UserAccountStatus.DEACTIVATED) as UserAccountStatus,
        groupCode:
          row.group_id === null
            ? null
            : (groupCodeById.get(row.group_id) ?? null),
        isDesignatedSubmitter:
          submitterByRegistration.get(row.id) ?? false,
        assignedSupervisorName:
          row.project_id === null
            ? null
            : (supervisorNameByProject.get(row.project_id) ?? null),
      };
      return serializeCohortStudent(row, derived);
    });
  }

  /** Cohort notification on the outbox (FR-061); summary context only. */
  private async enqueueCohortNotification(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      institutionName: string;
      registrationId: string;
      student: StudentUserRow;
      matriculationNumber: string;
    },
  ): Promise<void> {
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: input.scope.institutionId,
        event_type: COHORT_REGISTRATION_NOTIFICATION_EVENT,
        aggregate_type: "student_project_registration",
        aggregate_id: input.registrationId,
        payload_jsonb: {
          institution_id: input.scope.institutionId,
          institution_name: input.institutionName,
          email: input.student.email,
          full_name: input.student.full_name,
          programme_name: input.scope.programmeName,
          programme_code: input.scope.programmeCode,
          academic_session_label: input.scope.academicSessionLabel,
          matriculation_number: input.matriculationNumber,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }

  /** Invitation email on the outbox for a newly created student (FR-040). */
  private async enqueueInvitation(
    tx: Tx,
    input: {
      institutionId: string;
      institutionName: string;
      userId: string;
      email: string;
      fullName: string;
      rawToken: string;
      expiresAt: Date;
    },
  ): Promise<void> {
    const tokenEnvelope = this.deps.payloadCipher.encrypt(
      input.rawToken,
      `${input.userId}|${INSTITUTIONAL_USER_INVITATION_EVENT}`,
    );
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: input.institutionId,
        event_type: INSTITUTIONAL_USER_INVITATION_EVENT,
        aggregate_type: "user",
        aggregate_id: input.userId,
        payload_jsonb: {
          institution_id: input.institutionId,
          institution_name: input.institutionName,
          email: input.email,
          full_name: input.fullName,
          token_encrypted: tokenEnvelope,
          expires_at_utc: input.expiresAt.toISOString(),
          mfa_required: false,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }

  private async auditRegistration(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      actor: CoordinatorActor;
      actionCode:
        | typeof AUDIT_ACTIONS.COHORT_REGISTRATION_CREATED
        | typeof AUDIT_ACTIONS.COHORT_REGISTRATION_UPDATED
        | typeof AUDIT_ACTIONS.COHORT_REGISTRATION_REMOVED;
      registrationId: string;
      previousState?: Record<string, AuditStateSnapshot>;
      resultingState?: Record<string, AuditStateSnapshot>;
    },
  ): Promise<void> {
    await appendCoordinatorAudit(
      this.deps.auditWriter.appendAuditRecord,
      tx,
      {
        scope: input.scope,
        actor: input.actor,
        actionCode: input.actionCode,
        targetEntityType: "student_project_registrations",
        targetEntityId: input.registrationId,
        ...(input.previousState !== undefined
          ? { previousState: input.previousState }
          : {}),
        ...(input.resultingState !== undefined
          ? { resultingState: input.resultingState }
          : {}),
      },
    );
  }

  // -------------------------------------------------------------------------
  // Roster (FR-062)
  // -------------------------------------------------------------------------

  /**
   * `GET /coordinator/students` — the appointment scope's cohort roster,
   * searchable by name/email/matriculation and filterable by participation
   * status, allocation type and topic status. Ordered by matriculation
   * number (the roster's natural key) with cursor pagination. Reads stay
   * open in CLOSED sessions / archived programmes (AC-F12-03).
   */
  async listStudents(
    command: ListCohortStudentsCommand,
  ): Promise<ListCohortStudentsResult> {
    assertCoordinatorCommand(command);
    const { institutionId, query } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const filters: Prisma.student_project_registrationsWhereInput[] = [
          {
            institution_id: institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
        ];
        if (query.cohort_status !== undefined) {
          filters.push({
            cohort_status: query.cohort_status as student_cohort_status_enum,
          });
        }
        if (query.arrangement_type !== undefined) {
          filters.push({
            arrangement_type:
              query.arrangement_type as project_arrangement_enum,
          });
        }
        if (query.topic_status !== undefined) {
          const proposals = await tx.topic_proposals.findMany({
            where: {
              institution_id: institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
              status: query.topic_status as topic_proposal_status_enum,
            },
            select: { project_id: true },
          });
          filters.push({
            project_id: {
              in: [...new Set(proposals.map((row) => row.project_id))],
            },
          });
        }
        if (query.search !== undefined) {
          const matchingUsers = await tx.users.findMany({
            where: {
              institution_id: institutionId,
              is_platform_admin: false,
              OR: [
                { full_name: { contains: query.search, mode: "insensitive" } },
                { email: { contains: query.search, mode: "insensitive" } },
              ],
            },
            select: { id: true },
          });
          filters.push({
            OR: [
              {
                matriculation_number: {
                  contains: query.search,
                  mode: "insensitive",
                },
              },
              {
                student_user_id: {
                  in: matchingUsers.map((row) => row.id),
                },
              },
            ],
          });
        }
        if (query.cursor !== undefined) {
          const cursorRow =
            await tx.student_project_registrations.findFirst({
              where: {
                id: query.cursor,
                institution_id: institutionId,
                programme_id: scope.programmeId,
                academic_session_id: scope.academicSessionId,
              },
              select: { id: true, matriculation_number: true },
            });
          if (cursorRow === null) {
            throw validationError(
              "cursor",
              "cursor does not reference a registration in this cohort.",
            );
          }
          filters.push({
            OR: [
              {
                matriculation_number: {
                  gt: cursorRow.matriculation_number,
                },
              },
              {
                matriculation_number: cursorRow.matriculation_number,
                id: { gt: cursorRow.id },
              },
            ],
          });
        }

        const rows = await tx.student_project_registrations.findMany({
          where: { AND: filters },
          orderBy: [{ matriculation_number: "asc" }, { id: "asc" }],
          take: query.limit + 1,
          select: REGISTRATION_SELECT,
        });
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const items = await this.deriveRows(tx, institutionId, page);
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

  // -------------------------------------------------------------------------
  // Register (FR-059–FR-061, AC-F19-01…03)
  // -------------------------------------------------------------------------

  async registerStudent(
    command: RegisterCohortStudentCommand,
  ): Promise<RegisterCohortStudentResult> {
    assertCoordinatorCommand(command);
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          // One lock for capacity + duplicate checks, shared with F-13 so
          // concurrent IA creates and cohort registrations cannot overshoot
          // capacity or double-register (FR-039/FR-060).
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const scope = await this.loadScope(tx, command);
          assertCoordinatorScopeWritable(scope);
          const institutionName = await this.requireInstitutionName(
            tx,
            command.institutionId,
          );

          const { student, matriculationNumber } =
            "student_user_id" in command.body
              ? await this.resolveExistingStudent(tx, scope, command.body)
              : await this.createNewStudent(
                  tx,
                  scope,
                  command.actor,
                  institutionName,
                  command.body,
                );

          const registration =
            await tx.student_project_registrations.create({
              data: {
                institution_id: scope.institutionId,
                programme_id: scope.programmeId,
                academic_session_id: scope.academicSessionId,
                student_user_id: student.id,
                matriculation_number: matriculationNumber,
                cohort_status:
                  StudentCohortStatus.REGISTERED_AWAITING_TOPIC as student_cohort_status_enum,
                registered_by_coordinator_id: command.actor.userId,
              },
              select: REGISTRATION_SELECT,
            });

          await this.enqueueCohortNotification(tx, {
            scope,
            institutionName,
            registrationId: registration.id,
            student,
            matriculationNumber,
          });
          await this.auditRegistration(tx, {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.COHORT_REGISTRATION_CREATED,
            registrationId: registration.id,
            resultingState: registrationSnapshot(registration),
          });

          const [wire] = await this.deriveRows(tx, scope.institutionId, [
            registration,
          ]);
          if (wire === undefined) {
            throw new Error("registered cohort row did not serialise");
          }
          return wire;
        },
      );
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }
  }

  /**
   * Existing-student path: the user must belong to the tenant, hold an
   * ACTIVE STUDENT role, and not be DEACTIVATED (INVITED is registrable,
   * decision 15). Consumes no capacity. The matriculation number is the
   * user's institutional ID; a student without one cannot be registered
   * until the IA records it (F-13) — the coordinator never invents a
   * second copy.
   */
  private async resolveExistingStudent(
    tx: Tx,
    scope: CoordinatorScope,
    body: RegisterExistingCohortStudentBody,
  ): Promise<{ student: StudentUserRow; matriculationNumber: string }> {
    const student = await tx.users.findFirst({
      where: {
        id: body.student_user_id,
        institution_id: scope.institutionId,
        is_platform_admin: false,
      },
      select: STUDENT_USER_SELECT,
    });
    if (student === null) {
      throw validationError(
        "student_user_id",
        "student_user_id does not reference a user in this institution.",
      );
    }
    if (student.account_status === UserAccountStatus.DEACTIVATED) {
      throw validationError(
        "student_user_id",
        "A deactivated user cannot be registered into a cohort.",
      );
    }
    const studentRole = await tx.user_role_assignments.findFirst({
      where: {
        institution_id: scope.institutionId,
        user_id: student.id,
        role_code: RoleCode.STUDENT,
        status: "ACTIVE",
      },
      select: { id: true },
    });
    if (studentRole === null) {
      throw validationError(
        "student_user_id",
        "The selected user does not hold the STUDENT role (FR-059).",
      );
    }
    if (
      student.institutional_id_number === null ||
      student.institutional_id_number.length === 0
    ) {
      throw validationError(
        "student_user_id",
        "The selected student has no institutional ID recorded; it must be set (F-13) before cohort registration so the matriculation number is authoritative.",
      );
    }
    await this.assertNotRegistered(
      tx,
      scope,
      student.id,
      student.institutional_id_number,
    );
    return {
      student,
      matriculationNumber: student.institutional_id_number,
    };
  }

  /**
   * New-student path: creates the INVITED STUDENT user in this transaction
   * (F-13 machinery: capacity gate, global email uniqueness, invitation
   * outbox, user-created audit), affiliated to the programme's department
   * with matriculation number as institutional ID.
   */
  private async createNewStudent(
    tx: Tx,
    scope: CoordinatorScope,
    actor: CoordinatorActor,
    institutionName: string,
    body: RegisterNewCohortStudentBody,
  ): Promise<{ student: StudentUserRow; matriculationNumber: string }> {
    const guardian = resolveGuardianState({
      isUnder18: body.is_under_18,
      guardianName: body.guardian_name ?? null,
      guardianEmail: body.guardian_email ?? null,
      guardianConsentStatus: body.guardian_consent_status,
    });
    await this.acquireEmailLock(tx, body.email);

    const capacity = await readInstitutionUserCapacity(
      tx,
      scope.institutionId,
    );
    if (institutionCapacityExceeded(capacity, 1)) {
      throw validationError(
        "capacity",
        `Institution user capacity reached: ${String(capacity.countedUsers)} of ${String(capacity.limit)} users (ACTIVE + INVITED). Creating another user would exceed the subscribed capacity or the 5,000 ceiling (FR-039).`,
      );
    }
    const emailClash = await tx.users.findFirst({
      where: { email: body.email },
      select: { id: true },
    });
    if (emailClash !== null) {
      throw emailInUse();
    }
    const idClash = await tx.users.findFirst({
      where: {
        institution_id: scope.institutionId,
        institutional_id_number: body.matriculation_number,
      },
      select: { id: true },
    });
    if (idClash !== null) {
      throw matriculationInUse();
    }
    await this.assertMatriculationFreeInCohort(
      tx,
      scope,
      body.matriculation_number,
    );

    const now = new Date();
    const invitationExpiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
    const rawToken = generateSingleUseToken();
    const created = await tx.users.create({
      data: {
        institution_id: scope.institutionId,
        is_platform_admin: false,
        full_name: body.full_name,
        email: body.email,
        institutional_id_number: body.matriculation_number,
        primary_department_id: scope.departmentId,
        account_status: UserAccountStatus.INVITED,
        is_under_18: guardian.isUnder18,
        guardian_name: guardian.guardianName,
        guardian_email: guardian.guardianEmail,
        guardian_consent_status:
          guardian.guardianConsentStatus as guardian_consent_status_enum,
        mfa_required: false,
        invitation_token_hash: hashSingleUseToken(rawToken),
        invitation_expires_at: invitationExpiresAt,
        created_at: now,
        updated_at: now,
      },
      select: STUDENT_USER_SELECT,
    });

    await tx.user_role_assignments.create({
      data: {
        institution_id: scope.institutionId,
        user_id: created.id,
        role_code: RoleCode.STUDENT,
        assigned_by_user_id: actor.userId,
      },
    });

    await this.enqueueInvitation(tx, {
      institutionId: scope.institutionId,
      institutionName,
      userId: created.id,
      email: created.email,
      fullName: created.full_name,
      rawToken,
      expiresAt: invitationExpiresAt,
    });

    // The user creation is audited exactly as an F-13 creation (actor is
    // the coordinator), in addition to the registration audit the caller
    // appends — both commit or roll back together.
    await this.deps.auditWriter.appendAuditRecord(tx, {
      institutionId: scope.institutionId,
      programmeId: scope.programmeId,
      academicSessionId: scope.academicSessionId,
      actorUserId: actor.userId,
      actorRole: actor.activeRole,
      actorIp: actor.ip,
      actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_CREATED,
      targetEntityType: "users",
      targetEntityId: created.id,
      resultingState: {
        account_status: created.account_status,
        primary_department_id: scope.departmentId,
        is_under_18: guardian.isUnder18,
        guardian_consent_status: guardian.guardianConsentStatus,
        roles: [RoleCode.STUDENT],
      },
      outcome: "SUCCESS",
    });

    return { student: created, matriculationNumber: body.matriculation_number };
  }

  /** FR-060: one registration per student and per matriculation in scope. */
  private async assertNotRegistered(
    tx: Tx,
    scope: CoordinatorScope,
    studentUserId: string,
    matriculationNumber: string,
  ): Promise<void> {
    const existing = await tx.student_project_registrations.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
        student_user_id: studentUserId,
      },
      select: { id: true },
    });
    if (existing !== null) {
      throw duplicateRegistration();
    }
    await this.assertMatriculationFreeInCohort(tx, scope, matriculationNumber);
  }

  private async assertMatriculationFreeInCohort(
    tx: Tx,
    scope: CoordinatorScope,
    matriculationNumber: string,
    excludeRegistrationId?: string,
  ): Promise<void> {
    const clash = await tx.student_project_registrations.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
        matriculation_number: matriculationNumber,
        ...(excludeRegistrationId !== undefined
          ? { id: { not: excludeRegistrationId } }
          : {}),
      },
      select: { id: true },
    });
    if (clash !== null) {
      throw matriculationInCohort();
    }
  }

  private async requireRegistrationInScope(
    tx: Tx,
    scope: CoordinatorScope,
    registrationId: string,
  ): Promise<CohortStudentRow> {
    const row = await tx.student_project_registrations.findFirst({
      where: {
        id: registrationId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: REGISTRATION_SELECT,
    });
    if (row === null) {
      // Another programme/session/tenant's registration is
      // indistinguishable from a nonexistent one (BR-03).
      throw registrationNotFound();
    }
    return row;
  }

  // -------------------------------------------------------------------------
  // Correct + remove (FR-062)
  // -------------------------------------------------------------------------

  /**
   * `PATCH /coordinator/students/{registration_id}` — matriculation-number
   * correction. The registration copy and the user's institutional ID move
   * together atomically, so the two stored copies never disagree. A
   * case-only or identical value is a no-op with no audit record.
   */
  async updateStudent(
    command: UpdateCohortStudentCommand,
  ): Promise<UpdateCohortStudentResult> {
    assertCoordinatorCommand(command);
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const scope = await this.loadScope(tx, command);
          assertCoordinatorScopeWritable(scope);
          const registration = await this.requireRegistrationInScope(
            tx,
            scope,
            command.registrationId,
          );
          const next = command.body.matriculation_number;
          if (
            next.toLowerCase() ===
            registration.matriculation_number.toLowerCase()
          ) {
            const [wire] = await this.deriveRows(tx, scope.institutionId, [
              registration,
            ]);
            if (wire === undefined) {
              throw new Error("cohort row did not serialise");
            }
            return wire;
          }

          await this.assertMatriculationFreeInCohort(
            tx,
            scope,
            next,
            registration.id,
          );
          const idClash = await tx.users.findFirst({
            where: {
              institution_id: scope.institutionId,
              institutional_id_number: next,
              id: { not: registration.student_user_id },
            },
            select: { id: true },
          });
          if (idClash !== null) {
            throw matriculationInUse();
          }

          const updated = await tx.student_project_registrations.update({
            where: { id: registration.id },
            data: { matriculation_number: next, updated_at: new Date() },
            select: REGISTRATION_SELECT,
          });
          await tx.users.update({
            where: { id: registration.student_user_id },
            data: {
              institutional_id_number: next,
              updated_at: new Date(),
            },
          });
          await this.auditRegistration(tx, {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.COHORT_REGISTRATION_UPDATED,
            registrationId: registration.id,
            previousState: registrationSnapshot(registration),
            resultingState: registrationSnapshot(updated),
          });

          const [wire] = await this.deriveRows(tx, scope.institutionId, [
            updated,
          ]);
          if (wire === undefined) {
            throw new Error("updated cohort row did not serialise");
          }
          return wire;
        },
      );
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }
  }

  /**
   * `POST /coordinator/students/{registration_id}/remove` — removal of a
   * registration made in error, only while unallocated and never
   * submitted: no project, no group, arrangement UNASSIGNED, still
   * awaiting topic/allocation, no group membership. Hard delete of the
   * registration only (no WITHDRAWN enum); the user account, roles and
   * audit history are untouched, and re-registering afterwards is allowed.
   */
  async removeStudent(
    command: RemoveCohortStudentCommand,
  ): Promise<RemoveCohortStudentResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const registration = await this.requireRegistrationInScope(
          tx,
          scope,
          command.registrationId,
        );

        const membership = await tx.project_group_members.findFirst({
          where: {
            institution_id: scope.institutionId,
            student_registration_id: registration.id,
          },
          select: { id: true },
        });
        const removable =
          registration.project_id === null &&
          registration.group_id === null &&
          registration.arrangement_type === "UNASSIGNED" &&
          registration.cohort_status ===
            StudentCohortStatus.REGISTERED_AWAITING_TOPIC &&
          membership === null;
        if (!removable) {
          throw validationError(
            "registration_id",
            "Only an unallocated registration with no submissions can be removed from the cohort (FR-062).",
          );
        }

        const [wire] = await this.deriveRows(tx, scope.institutionId, [
          registration,
        ]);
        await tx.student_project_registrations.delete({
          where: { id: registration.id },
        });
        await this.auditRegistration(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.COHORT_REGISTRATION_REMOVED,
          registrationId: registration.id,
          previousState: registrationSnapshot(registration),
        });
        if (wire === undefined) {
          throw new Error("removed cohort row did not serialise");
        }
        return wire;
      },
    );
  }
}
