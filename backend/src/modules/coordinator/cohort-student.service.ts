import { randomUUID } from "node:crypto";

import {
  GuardianConsentStatus,
  RoleCode,
  StudentCohortStatus,
  UserAccountStatus,
  type SupervisorEligibilityStatus,
  type BulkUserImportRowError,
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
import { parseBulkCohortImportCsv } from "./cohort-student-import.csv.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorCommand,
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
  type BulkCohortImportReportWire,
  type CohortStudentWire,
} from "./cohort-student.serializer.js";
import type {
  BulkImportCohortStudentsCommand,
  BulkImportCohortStudentsResult,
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
  BulkImportCohortStudentRow,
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
            select: {
              project_id: true,
              supervisor_user_id: true,
              supervisor_record_id: true,
            },
          });
    const supervisorRecords =
      assignments.length === 0
        ? []
        : await tx.supervisor_records.findMany({
            where: {
              institution_id: institutionId,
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
        assignedSupervisorEligibilityStatus:
          row.project_id === null
            ? null
            : (supervisorEligibilityByProject.get(row.project_id) ?? null),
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

  // -------------------------------------------------------------------------
  // Bulk cohort CSV import (F-19, Step 2)
  // -------------------------------------------------------------------------

  /**
   * `POST /coordinator/students/bulk-import?dry_run=true|false` — atomic
   * bulk cohort registration mirroring the settled F-13 contract. The whole
   * file is validated first — row shape, guardian consistency, in-file
   * duplicates, existing-identity matching, in-cohort duplicates and
   * capacity for the batch's *new* users — and any error rejects
   * everything: no partial import, ever. A dry run performs the same
   * validation (under the lifecycle lock, scope write guard included) and
   * writes nothing: no users, registrations, outbox events or audit record.
   * A rejected import likewise writes nothing; the per-row report (never
   * echoing cell values) is the record of the attempt.
   *
   * Row identity matching: a row whose email and matriculation number both
   * match the same existing tenant STUDENT user registers that user
   * (INVITED allowed, DEACTIVATED rejected, no capacity consumed, identity
   * fields in the file are not applied — they belong to the IA's F-13
   * surface). Email and matriculation pointing at different users, or one
   * matching while the other disagrees, is a per-row identity-mismatch
   * error — the import never guesses which copy is right. A row matching
   * nobody creates the INVITED student exactly as single registration does
   * (STUDENT role, programme's department, capacity gate, invitation
   * outbox). Every registered student gets the cohort notification
   * (FR-061); one batch audit record carries counts and IDs only.
   */
  async bulkImportStudents(
    command: BulkImportCohortStudentsCommand,
  ): Promise<BulkImportCohortStudentsResult> {
    assertCoordinatorCommand(command);
    const { dryRun } = command;
    const parsed = parseBulkCohortImportCsv(command.csvText);
    const errors: BulkUserImportRowError[] = [...parsed.errors];
    const invalidLines = new Set<number>(
      errors.flatMap((error) => (error.row === null ? [] : [error.row])),
    );
    const duplicateLines = new Set<number>();

    // Guardian-consent consistency per row (FR-041, record-only OD-22),
    // identical rules to single registration.
    const guardianByLine = new Map<number, GuardianState>();
    for (const { line, row } of parsed.rows) {
      try {
        guardianByLine.set(
          line,
          resolveGuardianState({
            isUnder18: row.is_under_18,
            guardianName: row.guardian_name,
            guardianEmail: row.guardian_email,
            guardianConsentStatus: row.guardian_consent_status,
          }),
        );
      } catch (error) {
        if (!(error instanceof AppError)) {
          throw error;
        }
        const fieldError = error.fieldErrors?.[0];
        errors.push({
          row: line,
          field: fieldError?.field ?? "guardian_consent_status",
          code: "GUARDIAN_INCONSISTENT",
          message: fieldError?.message ?? error.message,
        });
        invalidLines.add(line);
      }
    }

    // In-file duplicates, case-insensitive (emails and matriculation
    // numbers are CITEXT).
    const firstEmailLine = new Map<string, number>();
    const firstMatricLine = new Map<string, number>();
    for (const { line, row } of parsed.rows) {
      const emailKey = row.email.toLowerCase();
      const firstEmail = firstEmailLine.get(emailKey);
      if (firstEmail === undefined) {
        firstEmailLine.set(emailKey, line);
      } else {
        errors.push({
          row: line,
          field: "email",
          code: "DUPLICATE_IN_FILE",
          message: `email duplicates row ${String(firstEmail)} in this file.`,
        });
        invalidLines.add(line);
        duplicateLines.add(line);
      }
      const matricKey = row.matriculation_number.toLowerCase();
      const firstMatric = firstMatricLine.get(matricKey);
      if (firstMatric === undefined) {
        firstMatricLine.set(matricKey, line);
      } else {
        errors.push({
          row: line,
          field: "matriculation_number",
          code: "DUPLICATE_IN_FILE",
          message: `matriculation_number duplicates row ${String(firstMatric)} in this file.`,
        });
        invalidLines.add(line);
        duplicateLines.add(line);
      }
    }

    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          // One lock for capacity + duplicate checks, shared with F-13 and
          // single cohort registration (FR-039/FR-060).
          await acquireInstitutionLifecycleLock(tx, command.institutionId);
          const scope = await this.loadScope(tx, command);
          assertCoordinatorScopeWritable(scope);
          if (!dryRun) {
            // Same lock order as single registration (lifecycle, then
            // emails), emails sorted so concurrent imports cannot deadlock.
            const emails = [
              ...new Set(
                parsed.rows.map(({ row }) => row.email.toLowerCase()),
              ),
            ].sort();
            for (const email of emails) {
              await this.acquireEmailLock(tx, email);
            }
          }

          // Existing identities: email globally (login resolves across
          // tenants), matriculation number (= institutional ID) within the
          // tenant.
          const emails = parsed.rows.map(({ row }) => row.email);
          const usersByEmail =
            emails.length === 0
              ? []
              : await tx.users.findMany({
                  where: { email: { in: emails } },
                  select: {
                    ...STUDENT_USER_SELECT,
                    institution_id: true,
                    is_platform_admin: true,
                  },
                });
          const userByEmailKey = new Map(
            usersByEmail.map((user) => [user.email.toLowerCase(), user]),
          );
          const matriculationNumbers = parsed.rows.map(
            ({ row }) => row.matriculation_number,
          );
          const usersByMatric =
            matriculationNumbers.length === 0
              ? []
              : await tx.users.findMany({
                  where: {
                    institution_id: scope.institutionId,
                    institutional_id_number: { in: matriculationNumbers },
                  },
                  select: {
                    ...STUDENT_USER_SELECT,
                    institution_id: true,
                    is_platform_admin: true,
                  },
                });
          const userByMatricKey = new Map(
            usersByMatric.flatMap((user) =>
              user.institutional_id_number === null
                ? []
                : [
                    [
                      user.institutional_id_number.toLowerCase(),
                      user,
                    ] as const,
                  ],
            ),
          );

          const candidateIds = [
            ...new Set([
              ...usersByEmail.map((user) => user.id),
              ...usersByMatric.map((user) => user.id),
            ]),
          ];
          const studentRoles =
            candidateIds.length === 0
              ? []
              : await tx.user_role_assignments.findMany({
                  where: {
                    institution_id: scope.institutionId,
                    user_id: { in: candidateIds },
                    role_code: RoleCode.STUDENT,
                    status: "ACTIVE",
                  },
                  select: { user_id: true },
                });
          const studentRoleUserIds = new Set(
            studentRoles.map((row) => row.user_id),
          );

          // Registrations already in this cohort, by student or by
          // matriculation number (FR-060).
          const cohortRegistrations =
            matriculationNumbers.length === 0 && candidateIds.length === 0
              ? []
              : await tx.student_project_registrations.findMany({
                  where: {
                    institution_id: scope.institutionId,
                    programme_id: scope.programmeId,
                    academic_session_id: scope.academicSessionId,
                    OR: [
                      {
                        matriculation_number: { in: matriculationNumbers },
                      },
                      ...(candidateIds.length === 0
                        ? []
                        : [{ student_user_id: { in: candidateIds } }]),
                    ],
                  },
                  select: { student_user_id: true, matriculation_number: true },
                });
          const registeredStudentIds = new Set(
            cohortRegistrations.map((row) => row.student_user_id),
          );
          const registeredMatricKeys = new Set(
            cohortRegistrations.map((row) =>
              row.matriculation_number.toLowerCase(),
            ),
          );

          interface ClassifiedRow {
            line: number;
            row: BulkImportCohortStudentRow;
            existingStudent: StudentUserRow | null;
          }
          const classified: ClassifiedRow[] = [];
          for (const { line, row } of parsed.rows) {
            const byEmail = userByEmailKey.get(row.email.toLowerCase());
            const byMatric = userByMatricKey.get(
              row.matriculation_number.toLowerCase(),
            );
            const rowError = (
              field: string,
              code: string,
              message: string,
            ): void => {
              errors.push({ row: line, field, code, message });
              invalidLines.add(line);
            };

            if (
              byEmail !== undefined &&
              byMatric !== undefined &&
              byEmail.id !== byMatric.id
            ) {
              rowError(
                "email",
                "IDENTITY_MISMATCH",
                "email and matriculation_number belong to different existing users; correct the row so both identify the same student.",
              );
              continue;
            }
            const matched = byEmail ?? byMatric;
            if (matched === undefined) {
              if (
                registeredMatricKeys.has(
                  row.matriculation_number.toLowerCase(),
                )
              ) {
                rowError(
                  "matriculation_number",
                  "ALREADY_REGISTERED_IN_COHORT",
                  "A student with this matriculation number is already registered in this programme and academic session cohort (FR-060).",
                );
                continue;
              }
              classified.push({ line, row, existingStudent: null });
              continue;
            }
            if (
              matched.institution_id !== scope.institutionId ||
              matched.is_platform_admin
            ) {
              // Email is global: an account in another tenant (or a
              // platform admin) can never be cohort-registered here, and a
              // new user cannot reuse the email.
              rowError(
                "email",
                "EMAIL_ALREADY_EXISTS",
                "An account with this email already exists.",
              );
              continue;
            }
            if (
              byEmail !== undefined &&
              (matched.institutional_id_number === null ||
                matched.institutional_id_number.toLowerCase() !==
                  row.matriculation_number.toLowerCase())
            ) {
              rowError(
                "matriculation_number",
                "IDENTITY_MISMATCH",
                "matriculation_number does not match the existing account for this email; correct the row or fix the institutional ID first (F-13).",
              );
              continue;
            }
            if (
              byMatric !== undefined &&
              matched.email.toLowerCase() !== row.email.toLowerCase()
            ) {
              rowError(
                "email",
                "IDENTITY_MISMATCH",
                "email does not match the existing account for this matriculation_number; correct the row or fix the account email first (F-13).",
              );
              continue;
            }
            if (matched.account_status === UserAccountStatus.DEACTIVATED) {
              rowError(
                "email",
                "STUDENT_DEACTIVATED",
                "The existing account for this row is deactivated and cannot be registered into a cohort.",
              );
              continue;
            }
            if (!studentRoleUserIds.has(matched.id)) {
              rowError(
                "email",
                "NOT_A_STUDENT",
                "The existing account for this row does not hold the STUDENT role (FR-059).",
              );
              continue;
            }
            if (
              registeredStudentIds.has(matched.id) ||
              registeredMatricKeys.has(row.matriculation_number.toLowerCase())
            ) {
              rowError(
                "matriculation_number",
                "ALREADY_REGISTERED_IN_COHORT",
                "This student is already registered in this programme and academic session cohort (FR-060).",
              );
              continue;
            }
            classified.push({ line, row, existingStudent: matched });
          }

          // Capacity for the batch's new users only (FR-039): existing
          // students consume none, exactly as single registration.
          // Duplicate-in-file second occurrences are the same identity and
          // are not double-counted.
          const requestedUsers = classified.filter(
            (entry) =>
              entry.existingStudent === null &&
              !duplicateLines.has(entry.line),
          ).length;
          const capacity = await readInstitutionUserCapacity(
            tx,
            scope.institutionId,
          );
          const { countedUsers, limit } = capacity;
          if (institutionCapacityExceeded(capacity, requestedUsers)) {
            errors.push({
              row: null,
              field: "capacity",
              code: "CAPACITY_EXCEEDED",
              message: `Importing ${String(requestedUsers)} new student user(s) would exceed the institution user capacity: ${String(countedUsers)} of ${String(limit)} users (ACTIVE + INVITED) already counted (FR-039). Existing students in the file consume no capacity.`,
            });
          }

          errors.sort(
            (a, b) =>
              (a.row ?? Number.MAX_SAFE_INTEGER) -
                (b.row ?? Number.MAX_SAFE_INTEGER) ||
              a.field.localeCompare(b.field),
          );
          const validClassified = classified.filter(
            (entry) => !invalidLines.has(entry.line),
          );
          const report: BulkCohortImportReportWire = {
            dry_run: dryRun,
            valid: errors.length === 0,
            total_rows: parsed.totalRows,
            valid_rows: parsed.totalRows - invalidLines.size,
            error_rows: invalidLines.size,
            errors,
            capacity: {
              counted_users: countedUsers,
              limit,
              requested_users: requestedUsers,
            },
            existing_student_rows: validClassified.filter(
              (entry) => entry.existingStudent !== null,
            ).length,
            new_student_rows: validClassified.filter(
              (entry) => entry.existingStudent === null,
            ).length,
            import_id: null,
            created_count: 0,
            created_registration_ids: [],
            created_user_ids: [],
          };
          if (dryRun || errors.length > 0) {
            return report;
          }

          const institutionName = await this.requireInstitutionName(
            tx,
            scope.institutionId,
          );
          const now = new Date();
          const invitationExpiresAt = new Date(
            now.getTime() + INVITATION_TTL_MS,
          );
          const prepared = classified.map((entry) => {
            const guardian = guardianByLine.get(entry.line);
            if (guardian === undefined) {
              // Unreachable: guardian errors reject the batch above.
              throw new Error("bulk cohort import row missing guardian state");
            }
            return {
              ...entry,
              guardian,
              registrationId: randomUUID(),
              userId: entry.existingStudent?.id ?? randomUUID(),
              rawToken:
                entry.existingStudent === null
                  ? generateSingleUseToken()
                  : null,
            };
          });
          const newEntries = prepared.filter(
            (entry) => entry.existingStudent === null,
          );

          if (newEntries.length > 0) {
            await tx.users.createMany({
              data: newEntries.map((entry) => ({
                id: entry.userId,
                institution_id: scope.institutionId,
                is_platform_admin: false,
                full_name: entry.row.full_name,
                email: entry.row.email,
                institutional_id_number: entry.row.matriculation_number,
                primary_department_id: scope.departmentId,
                account_status: UserAccountStatus.INVITED,
                is_under_18: entry.guardian.isUnder18,
                guardian_name: entry.guardian.guardianName,
                guardian_email: entry.guardian.guardianEmail,
                guardian_consent_status: entry.guardian
                  .guardianConsentStatus as guardian_consent_status_enum,
                mfa_required: false,
                invitation_token_hash: hashSingleUseToken(
                  entry.rawToken ?? "",
                ),
                invitation_expires_at: invitationExpiresAt,
                created_at: now,
                updated_at: now,
              })),
            });
            await tx.user_role_assignments.createMany({
              data: newEntries.map((entry) => ({
                institution_id: scope.institutionId,
                user_id: entry.userId,
                role_code: RoleCode.STUDENT,
                assigned_by_user_id: command.actor.userId,
              })),
            });
          }
          await tx.student_project_registrations.createMany({
            data: prepared.map((entry) => ({
              id: entry.registrationId,
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
              student_user_id: entry.userId,
              matriculation_number:
                entry.existingStudent?.institutional_id_number ??
                entry.row.matriculation_number,
              cohort_status:
                StudentCohortStatus.REGISTERED_AWAITING_TOPIC as student_cohort_status_enum,
              registered_by_coordinator_id: command.actor.userId,
            })),
          });
          await tx.transactional_outbox_events.createMany({
            data: [
              ...newEntries.map((entry) => ({
                institution_id: scope.institutionId,
                event_type: INSTITUTIONAL_USER_INVITATION_EVENT,
                aggregate_type: "user",
                aggregate_id: entry.userId,
                payload_jsonb: {
                  institution_id: scope.institutionId,
                  institution_name: institutionName,
                  email: entry.row.email,
                  full_name: entry.row.full_name,
                  token_encrypted: this.deps.payloadCipher.encrypt(
                    entry.rawToken ?? "",
                    `${entry.userId}|${INSTITUTIONAL_USER_INVITATION_EVENT}`,
                  ),
                  expires_at_utc: invitationExpiresAt.toISOString(),
                  mfa_required: false,
                } satisfies Prisma.InputJsonObject,
              })),
              ...prepared.map((entry) => ({
                institution_id: scope.institutionId,
                event_type: COHORT_REGISTRATION_NOTIFICATION_EVENT,
                aggregate_type: "student_project_registration",
                aggregate_id: entry.registrationId,
                payload_jsonb: {
                  institution_id: scope.institutionId,
                  institution_name: institutionName,
                  email: entry.existingStudent?.email ?? entry.row.email,
                  full_name:
                    entry.existingStudent?.full_name ?? entry.row.full_name,
                  programme_name: scope.programmeName,
                  programme_code: scope.programmeCode,
                  academic_session_label: scope.academicSessionLabel,
                  matriculation_number:
                    entry.existingStudent?.institutional_id_number ??
                    entry.row.matriculation_number,
                } satisfies Prisma.InputJsonObject,
              })),
            ],
          });

          const importId = randomUUID();
          await appendCoordinatorAudit(
            this.deps.auditWriter.appendAuditRecord,
            tx,
            {
              scope,
              actor: command.actor,
              actionCode: AUDIT_ACTIONS.COHORT_REGISTRATIONS_BULK_IMPORTED,
              targetEntityType: "cohort_registration_import",
              targetEntityId: importId,
              resultingState: {
                total_rows: parsed.totalRows,
                created_count: prepared.length,
                existing_student_count: prepared.filter(
                  (entry) => entry.existingStudent !== null,
                ).length,
                new_student_count: newEntries.length,
                created_registration_ids: prepared.map(
                  (entry) => entry.registrationId,
                ),
                created_user_ids: newEntries.map((entry) => entry.userId),
                counted_users_before: countedUsers,
                capacity_limit: limit,
              },
            },
          );

          return {
            ...report,
            import_id: importId,
            created_count: prepared.length,
            created_registration_ids: prepared.map(
              (entry) => entry.registrationId,
            ),
            created_user_ids: newEntries.map((entry) => entry.userId),
          };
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
}
