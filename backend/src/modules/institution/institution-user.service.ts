import { randomUUID } from "node:crypto";

import {
  GuardianConsentStatus,
  MANDATORY_MFA_ROLES,
  RoleCode,
  UserAccountStatus,
  type BulkUserImportRowError,
  type InstitutionalRoleCode,
} from "@clario/shared-contracts";

import {
  Prisma,
  type guardian_consent_status_enum,
  type role_code_enum,
  type user_account_status_enum,
} from "../../generated/prisma/client.js";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import { baseLogger } from "../../infrastructure/logging/logger.js";
import {
  AUTH_PASSWORD_RESET_REQUESTED_EVENT,
  INSTITUTIONAL_USER_INVITATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import {
  generateSingleUseToken,
  hashSingleUseToken,
} from "../auth/auth.token.js";
import type { InstitutionDependencies } from "./deps.js";
import { parseBulkImportCsv } from "./institution-user-import.csv.js";
import type { InstitutionActor } from "./institution.types.js";
import {
  serializeInstitutionUser,
  type BulkImportReportWire,
  type InstitutionUserRow,
  type InstitutionUserWire,
} from "./institution-user.serializer.js";
import type {
  BulkImportInstitutionUsersCommand,
  BulkImportInstitutionUsersResult,
  CreateInstitutionUserCommand,
  CreateInstitutionUserResult,
  DeactivateInstitutionUserCommand,
  DeactivateInstitutionUserResult,
  ListInstitutionUsersCommand,
  ListInstitutionUsersResult,
  RecoveryAssistCommand,
  ReplaceInstitutionUserRolesCommand,
  ReplaceInstitutionUserRolesResult,
  RecoveryAssistResult,
  UpdateInstitutionUserCommand,
  UpdateInstitutionUserResult,
} from "./institution-user.types.js";

type Tx = Prisma.TransactionClient;

/**
 * F-13 institutional user lifecycle (REST §4.1 Module B, FR-038–FR-044).
 *
 * The IA's tenant comes from the session only (BR-01); `users` and
 * `user_sessions` are not RLS-protected, so every query here filters by the
 * session's `institution_id` explicitly, while role assignments, departments
 * and the subscription run under forced RLS in the same tenant transaction.
 * Every mutation appends its audit record in-transaction (BR-28) and every
 * email leaves through the transactional outbox (F-71) — never inline.
 *
 * Approved Slice 3 defaults applied here: capacity counts ACTIVE + INVITED;
 * duplicate emails are rejected across **all** accounts (login resolves an
 * email across tenants, F-05 precedent); self- and last-active-IA
 * deactivation are blocked; under-18 guardian consent is recorded, never
 * blocking (OD-22); an institution with no subscription row is bound only
 * by the 5,000 ceiling (F-03 precedent).
 */

/** Invitation lifetime, matching the F-01/F-05 invitations (FR-040). */
const INVITATION_TTL_MS = 72 * 60 * 60 * 1000;

/** MVP ceiling of users per institution (FR-039, SCA-02). */
export const INSTITUTION_USER_CEILING = 5000;

/** Reason recorded on sessions revoked by an F-13 deactivation (FR-043). */
const DEACTIVATED_REVOKE_REASON = "INSTITUTIONAL_USER_DEACTIVATED";

/**
 * Reason recorded on sessions revoked by an F-14 role change (FR-227);
 * matches the auth module's role-revocation reason so both paths read the
 * same in `user_sessions`.
 */
const ROLE_REVOKED_REASON = "ROLE_REVOKED";

const USER_SELECT = {
  id: true,
  institution_id: true,
  full_name: true,
  email: true,
  institutional_id_number: true,
  primary_department_id: true,
  account_status: true,
  is_under_18: true,
  guardian_name: true,
  guardian_email: true,
  guardian_consent_status: true,
  mfa_required: true,
  mfa_enrolled: true,
  last_login_at: true,
  invitation_expires_at: true,
  created_at: true,
  updated_at: true,
} as const;

/** Directory role order: enum declaration order, platform admin excluded. */
const ROLE_ORDER: InstitutionalRoleCode[] = [
  RoleCode.INSTITUTIONAL_ADMIN,
  RoleCode.PROJECT_COORDINATOR,
  RoleCode.PROJECT_SUPERVISOR,
  RoleCode.PROJECT_EXAMINER,
  RoleCode.STUDENT,
];

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function userNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Institutional user not found.",
  );
}

function emailInUse(): AppError {
  return validationError(
    "email",
    "An account with this email already exists.",
  );
}

function institutionalIdInUse(): AppError {
  return validationError(
    "institutional_id_number",
    "A user with this institutional ID already exists in the institution.",
  );
}

/**
 * The tenant is the session's institution (BR-01); the PEP-built context
 * must agree, otherwise the request is denied before any query runs.
 */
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
      "Institution user routes operate on the session's own tenant only (BR-01).",
    );
  }
}

/**
 * Collects every diagnostic string a `P2002` may carry (Prisma 7 driver
 * adapter nests the database error), mirroring the institution service.
 */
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
 * Backstop for the service-level uniqueness pre-checks: a concurrent writer
 * outside the advisory locks (e.g. F-01 onboarding) can still trip the DB
 * citext uniques, which map to the same field errors.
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
  if (
    haystack.includes("institutional_id") ||
    haystack.includes("idx_users_tenant_inst_id")
  ) {
    return institutionalIdInUse();
  }
  if (haystack.includes("email")) {
    return emailInUse();
  }
  return null;
}

function userSnapshot(
  row: InstitutionUserRow,
): Record<string, AuditStateSnapshot> {
  return {
    full_name: row.full_name,
    email: row.email,
    institutional_id_number: row.institutional_id_number,
    primary_department_id: row.primary_department_id,
    account_status: row.account_status,
    is_under_18: row.is_under_18,
    guardian_name: row.guardian_name,
    guardian_email: row.guardian_email,
    guardian_consent_status: row.guardian_consent_status,
    mfa_required: row.mfa_required,
  };
}

interface GuardianState {
  isUnder18: boolean;
  guardianName: string | null;
  guardianEmail: string | null;
  guardianConsentStatus: GuardianConsentStatus;
}

/**
 * Guardian-consent consistency (FR-041, record-only per OD-22): adults carry
 * no guardian data and `NOT_REQUIRED_ADULT`; under-18 users default to
 * `PENDING_VERIFICATION` and may record guardian details whenever known.
 * Nothing here blocks creation or activation.
 */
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

export interface InstitutionUserServiceDeps {
  dependencies: InstitutionDependencies;
}

export class InstitutionUserService {
  private readonly deps: InstitutionDependencies;

  constructor(deps: InstitutionUserServiceDeps) {
    this.deps = deps.dependencies;
  }

  private async audit(
    tx: Tx,
    input: {
      institutionId: string;
      actor: InstitutionActor;
      actionCode: (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
      targetEntityType?: string;
      targetEntityId: string;
      previousState?: Record<string, AuditStateSnapshot>;
      resultingState?: Record<string, AuditStateSnapshot>;
    },
  ): Promise<void> {
    await this.deps.auditWriter.appendAuditRecord(tx, {
      institutionId: input.institutionId,
      programmeId: null,
      academicSessionId: null,
      actorUserId: input.actor.userId,
      actorRole: input.actor.activeRole,
      actorIp: input.actor.ip,
      actionCode: input.actionCode,
      targetEntityType: input.targetEntityType ?? "users",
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

  /**
   * Transaction-scoped advisory lock serializing one institution's user
   * lifecycle mutations, so the capacity count (FR-039) and the
   * last-active-IA check cannot race a concurrent create/deactivate.
   */
  private async acquireLifecycleLock(
    tx: Tx,
    institutionId: string,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`clario:institution-users:${institutionId}`}))`;
  }

  /**
   * Serializes writers of one email across tenants: the DB unique is only
   * per-institution (plus platform admins), but login resolves email
   * globally, so F-13 enforces global uniqueness under this lock.
   */
  private async acquireEmailLock(tx: Tx, email: string): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`clario:user-email:${email.toLowerCase()}`}))`;
  }

  private async requireUser(
    tx: Tx,
    institutionId: string,
    userId: string,
  ): Promise<InstitutionUserRow> {
    const row = await tx.users.findFirst({
      where: {
        id: userId,
        institution_id: institutionId,
        is_platform_admin: false,
      },
      select: USER_SELECT,
    });
    if (row === null) {
      throw userNotFound();
    }
    return row;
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
   * A primary department must belong to the tenant and be ACTIVE — a user
   * cannot be affiliated to another institution's department (BR-01) or to
   * an archived one. Returns the department name for the wire shape.
   */
  private async assertDepartmentUsable(
    tx: Tx,
    institutionId: string,
    departmentId: string,
  ): Promise<string> {
    const department = await tx.departments.findFirst({
      where: { id: departmentId, institution_id: institutionId },
      select: { name: true, status: true },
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
    return department.name;
  }

  private async rolesForUsers(
    tx: Tx,
    institutionId: string,
    userIds: string[],
  ): Promise<Map<string, InstitutionalRoleCode[]>> {
    const roles = new Map<string, InstitutionalRoleCode[]>();
    if (userIds.length === 0) {
      return roles;
    }
    const assignments = await tx.user_role_assignments.findMany({
      where: {
        institution_id: institutionId,
        user_id: { in: userIds },
        status: "ACTIVE",
      },
      select: { user_id: true, role_code: true },
    });
    for (const assignment of assignments) {
      const list = roles.get(assignment.user_id) ?? [];
      list.push(assignment.role_code as InstitutionalRoleCode);
      roles.set(assignment.user_id, list);
    }
    for (const list of roles.values()) {
      list.sort(
        (a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b),
      );
    }
    return roles;
  }

  private async departmentNames(
    tx: Tx,
    institutionId: string,
    departmentIds: string[],
  ): Promise<Map<string, string>> {
    const names = new Map<string, string>();
    if (departmentIds.length === 0) {
      return names;
    }
    const rows = await tx.departments.findMany({
      where: { institution_id: institutionId, id: { in: departmentIds } },
      select: { id: true, name: true },
    });
    for (const row of rows) {
      names.set(row.id, row.name);
    }
    return names;
  }

  private async serializeOne(
    tx: Tx,
    institutionId: string,
    row: InstitutionUserRow,
  ): Promise<InstitutionUserWire> {
    const roles = await this.rolesForUsers(tx, institutionId, [row.id]);
    const names =
      row.primary_department_id === null
        ? new Map<string, string>()
        : await this.departmentNames(tx, institutionId, [
            row.primary_department_id,
          ]);
    return serializeInstitutionUser(row, {
      roles: roles.get(row.id) ?? [],
      primaryDepartmentName:
        row.primary_department_id === null
          ? null
          : (names.get(row.primary_department_id) ?? null),
    });
  }

  /**
   * Records the invitation email on the outbox (FR-040). Only the token
   * digest is stored on the user (by the caller); the raw token travels as
   * an encrypted envelope bound to the user and event type (F-71), exactly
   * like the F-01/F-05 invitations.
   */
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
      mfaRequired: boolean;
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
          mfa_required: input.mfaRequired,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }

  // -------------------------------------------------------------------------
  // Directory (F-13 §D)
  // -------------------------------------------------------------------------

  /** `GET /institution/users` — search/filter by status, role, department. */
  async listUsers(
    command: ListInstitutionUsersCommand,
  ): Promise<ListInstitutionUsersResult> {
    assertTenantScope(command);
    const { institutionId, query } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const filters: Prisma.usersWhereInput[] = [
          { institution_id: institutionId, is_platform_admin: false },
        ];
        if (query.status !== undefined) {
          filters.push({
            account_status: query.status as user_account_status_enum,
          });
        }
        if (query.department_id !== undefined) {
          filters.push({ primary_department_id: query.department_id });
        }
        if (query.search !== undefined) {
          filters.push({
            OR: [
              { full_name: { contains: query.search, mode: "insensitive" } },
              { email: { contains: query.search, mode: "insensitive" } },
              {
                institutional_id_number: {
                  contains: query.search,
                  mode: "insensitive",
                },
              },
            ],
          });
        }
        if (query.role !== undefined) {
          const assignments = await tx.user_role_assignments.findMany({
            where: {
              institution_id: institutionId,
              role_code: query.role as role_code_enum,
              status: "ACTIVE",
            },
            select: { user_id: true },
          });
          filters.push({
            id: { in: assignments.map((row) => row.user_id) },
          });
        }
        if (query.cursor !== undefined) {
          const cursorRow = await tx.users.findFirst({
            where: {
              id: query.cursor,
              institution_id: institutionId,
              is_platform_admin: false,
            },
            select: { id: true, full_name: true },
          });
          if (cursorRow === null) {
            throw validationError(
              "cursor",
              "cursor does not reference a user in this institution.",
            );
          }
          filters.push({
            OR: [
              { full_name: { gt: cursorRow.full_name } },
              { full_name: cursorRow.full_name, id: { gt: cursorRow.id } },
            ],
          });
        }

        const rows = await tx.users.findMany({
          where: { AND: filters },
          orderBy: [{ full_name: "asc" }, { id: "asc" }],
          take: query.limit + 1,
          select: USER_SELECT,
        });
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const roles = await this.rolesForUsers(
          tx,
          institutionId,
          page.map((row) => row.id),
        );
        const departmentIds = [
          ...new Set(
            page
              .map((row) => row.primary_department_id)
              .filter((id): id is string => id !== null),
          ),
        ];
        const names = await this.departmentNames(
          tx,
          institutionId,
          departmentIds,
        );
        const items = page.map((row) =>
          serializeInstitutionUser(row, {
            roles: roles.get(row.id) ?? [],
            primaryDepartmentName:
              row.primary_department_id === null
                ? null
                : (names.get(row.primary_department_id) ?? null),
          }),
        );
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
  // Create + invite (FR-038–FR-041, AC-F13-01/03)
  // -------------------------------------------------------------------------

  async createUser(
    command: CreateInstitutionUserCommand,
  ): Promise<CreateInstitutionUserResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;
    const guardian = resolveGuardianState({
      isUnder18: body.is_under_18,
      guardianName: body.guardian_name ?? null,
      guardianEmail: body.guardian_email ?? null,
      guardianConsentStatus: body.guardian_consent_status,
    });
    const mfaRequired = body.initial_roles.some((role) =>
      MANDATORY_MFA_ROLES.includes(role),
    );

    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          await this.acquireEmailLock(tx, body.email);

          // Capacity gate (FR-039, AC-F13-03): ACTIVE + INVITED against the
          // contracted maximum, never above the 5,000 ceiling; no
          // subscription row means the ceiling alone binds. Counted under
          // the lifecycle lock so concurrent creates cannot overshoot.
          const subscription =
            await tx.institutional_subscriptions.findUnique({
              where: { institution_id: institutionId },
              select: { contracted_max_users: true },
            });
          const limit = Math.min(
            subscription?.contracted_max_users ?? INSTITUTION_USER_CEILING,
            INSTITUTION_USER_CEILING,
          );
          const countedUsers = await tx.users.count({
            where: {
              institution_id: institutionId,
              account_status: {
                in: [UserAccountStatus.ACTIVE, UserAccountStatus.INVITED],
              },
            },
          });
          if (countedUsers + 1 > limit) {
            throw validationError(
              "capacity",
              `Institution user capacity reached: ${String(countedUsers)} of ${String(limit)} users (ACTIVE + INVITED). Creating another user would exceed the subscribed capacity or the 5,000 ceiling (FR-039).`,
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
              institution_id: institutionId,
              institutional_id_number: body.institutional_id_number,
            },
            select: { id: true },
          });
          if (idClash !== null) {
            throw institutionalIdInUse();
          }

          const departmentId = body.primary_department_id ?? null;
          const departmentName =
            departmentId === null
              ? null
              : await this.assertDepartmentUsable(
                  tx,
                  institutionId,
                  departmentId,
                );
          const institutionName = await this.requireInstitutionName(
            tx,
            institutionId,
          );

          const now = new Date();
          const invitationExpiresAt = new Date(
            now.getTime() + INVITATION_TTL_MS,
          );
          const rawToken = generateSingleUseToken();
          const created = await tx.users.create({
            data: {
              institution_id: institutionId,
              is_platform_admin: false,
              full_name: body.full_name,
              email: body.email,
              institutional_id_number: body.institutional_id_number,
              primary_department_id: departmentId,
              account_status: UserAccountStatus.INVITED,
              is_under_18: guardian.isUnder18,
              guardian_name: guardian.guardianName,
              guardian_email: guardian.guardianEmail,
              guardian_consent_status:
                guardian.guardianConsentStatus as guardian_consent_status_enum,
              // IA / Coordinator initial roles require MFA from the start
              // (FR-040, FR-048); activation preserves the flag.
              mfa_required: mfaRequired,
              invitation_token_hash: hashSingleUseToken(rawToken),
              invitation_expires_at: invitationExpiresAt,
              created_at: now,
              updated_at: now,
            },
            select: USER_SELECT,
          });

          await tx.user_role_assignments.createMany({
            data: body.initial_roles.map((role) => ({
              institution_id: institutionId,
              user_id: created.id,
              role_code: role as role_code_enum,
              assigned_by_user_id: actor.userId,
            })),
          });

          await this.enqueueInvitation(tx, {
            institutionId,
            institutionName,
            userId: created.id,
            email: created.email,
            fullName: created.full_name,
            rawToken,
            expiresAt: invitationExpiresAt,
            mfaRequired,
          });

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_CREATED,
            targetEntityId: created.id,
            resultingState: {
              ...userSnapshot(created),
              roles: [...body.initial_roles],
            },
          });

          return serializeInstitutionUser(created, {
            roles: [...body.initial_roles].sort(
              (a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b),
            ),
            primaryDepartmentName: departmentName,
          });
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

  // -------------------------------------------------------------------------
  // Bulk CSV import (FR-038, FR-039, AC-F13-01/03)
  // -------------------------------------------------------------------------

  /**
   * Atomic bulk import with dry-run preview. The whole file is validated
   * first — row shape, in-file duplicates, guardian consistency, department
   * codes, global email / per-institution ID existence, and capacity for the
   * entire batch — and any error rejects everything: no partial import, ever.
   * A dry run performs the same validation (under the lifecycle lock, so the
   * capacity preview is consistent) and writes nothing: no users, no outbox
   * events, no audit record, because nothing mutated. A successful import is
   * one transaction: every INVITED user, role assignment and invitation
   * outbox event, plus one batch audit record carrying the created user IDs
   * (counts and IDs only — never CSV content). A rejected import also writes
   * no audit record; the per-row report is the record of the attempt.
   */
  async bulkImportUsers(
    command: BulkImportInstitutionUsersCommand,
  ): Promise<BulkImportInstitutionUsersResult> {
    assertTenantScope(command);
    const { institutionId, actor, dryRun } = command;
    const parsed = parseBulkImportCsv(command.csvText);
    const errors: BulkUserImportRowError[] = [...parsed.errors];
    const invalidLines = new Set<number>(
      errors.flatMap((error) => (error.row === null ? [] : [error.row])),
    );

    // Guardian-consent consistency per row (FR-041, record-only OD-22),
    // identical rules to single-create.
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

    // In-file duplicates, case-insensitive (emails and IDs are CITEXT).
    const firstEmailLine = new Map<string, number>();
    const firstIdLine = new Map<string, number>();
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
      }
      const idKey = row.institutional_id.toLowerCase();
      const firstId = firstIdLine.get(idKey);
      if (firstId === undefined) {
        firstIdLine.set(idKey, line);
      } else {
        errors.push({
          row: line,
          field: "institutional_id",
          code: "DUPLICATE_IN_FILE",
          message: `institutional_id duplicates row ${String(firstId)} in this file.`,
        });
        invalidLines.add(line);
      }
    }

    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          if (!dryRun) {
            // Same lock order as single-create (lifecycle, then emails),
            // emails sorted so concurrent imports cannot deadlock.
            const emails = [
              ...new Set(
                parsed.rows.map(({ row }) => row.email.toLowerCase()),
              ),
            ].sort();
            for (const email of emails) {
              await this.acquireEmailLock(tx, email);
            }
          }

          // Department codes resolve inside the tenant (BR-01); archived
          // departments cannot take new affiliations, as in single-create.
          const departmentCodes = [
            ...new Set(
              parsed.rows.flatMap(({ row }) =>
                row.department_code === null
                  ? []
                  : [row.department_code.toUpperCase()],
              ),
            ),
          ];
          const departments =
            departmentCodes.length === 0
              ? []
              : await tx.departments.findMany({
                  where: {
                    institution_id: institutionId,
                    code: { in: departmentCodes },
                  },
                  select: { id: true, code: true, status: true },
                });
          const departmentByCode = new Map(
            departments.map((department) => [
              department.code.toUpperCase(),
              department,
            ]),
          );
          for (const { line, row } of parsed.rows) {
            if (row.department_code === null) {
              continue;
            }
            const department = departmentByCode.get(
              row.department_code.toUpperCase(),
            );
            if (department === undefined) {
              errors.push({
                row: line,
                field: "department_code",
                code: "UNKNOWN_DEPARTMENT_CODE",
                message:
                  "department_code does not match a department in this institution.",
              });
              invalidLines.add(line);
            } else if (department.status !== "ACTIVE") {
              errors.push({
                row: line,
                field: "department_code",
                code: "DEPARTMENT_ARCHIVED",
                message: "department_code references an archived department.",
              });
              invalidLines.add(line);
            }
          }

          // Existing identities: email globally (login resolves across
          // tenants), institutional ID within the tenant.
          const emails = parsed.rows.map(({ row }) => row.email);
          const existingEmails =
            emails.length === 0
              ? []
              : await tx.users.findMany({
                  where: { email: { in: emails } },
                  select: { email: true },
                });
          const existingEmailKeys = new Set(
            existingEmails.map((user) => user.email.toLowerCase()),
          );
          const institutionalIds = parsed.rows.map(
            ({ row }) => row.institutional_id,
          );
          const existingIds =
            institutionalIds.length === 0
              ? []
              : await tx.users.findMany({
                  where: {
                    institution_id: institutionId,
                    institutional_id_number: { in: institutionalIds },
                  },
                  select: { institutional_id_number: true },
                });
          const existingIdKeys = new Set(
            existingIds.flatMap((user) =>
              user.institutional_id_number === null
                ? []
                : [user.institutional_id_number.toLowerCase()],
            ),
          );
          for (const { line, row } of parsed.rows) {
            if (existingEmailKeys.has(row.email.toLowerCase())) {
              errors.push({
                row: line,
                field: "email",
                code: "EMAIL_ALREADY_EXISTS",
                message: "An account with this email already exists.",
              });
              invalidLines.add(line);
            }
            if (existingIdKeys.has(row.institutional_id.toLowerCase())) {
              errors.push({
                row: line,
                field: "institutional_id",
                code: "INSTITUTIONAL_ID_ALREADY_EXISTS",
                message:
                  "A user with this institutional ID already exists in the institution.",
              });
              invalidLines.add(line);
            }
          }

          // Capacity for the entire batch (FR-039, AC-F13-03), same gate as
          // single-create: ACTIVE + INVITED under the lifecycle lock against
          // the contracted maximum, capped at the 5,000 ceiling, binding
          // regardless of subscription status.
          const subscription =
            await tx.institutional_subscriptions.findUnique({
              where: { institution_id: institutionId },
              select: { contracted_max_users: true },
            });
          const limit = Math.min(
            subscription?.contracted_max_users ?? INSTITUTION_USER_CEILING,
            INSTITUTION_USER_CEILING,
          );
          const countedUsers = await tx.users.count({
            where: {
              institution_id: institutionId,
              account_status: {
                in: [UserAccountStatus.ACTIVE, UserAccountStatus.INVITED],
              },
            },
          });
          if (countedUsers + parsed.totalRows > limit) {
            errors.push({
              row: null,
              field: "capacity",
              code: "CAPACITY_EXCEEDED",
              message: `Importing ${String(parsed.totalRows)} users would exceed the institution user capacity: ${String(countedUsers)} of ${String(limit)} users (ACTIVE + INVITED) already counted (FR-039).`,
            });
          }

          errors.sort(
            (a, b) =>
              (a.row ?? Number.MAX_SAFE_INTEGER) -
                (b.row ?? Number.MAX_SAFE_INTEGER) ||
              a.field.localeCompare(b.field),
          );
          const report: BulkImportReportWire = {
            dry_run: dryRun,
            valid: errors.length === 0,
            total_rows: parsed.totalRows,
            valid_rows: parsed.totalRows - invalidLines.size,
            error_rows: invalidLines.size,
            errors,
            capacity: {
              counted_users: countedUsers,
              limit,
              requested_users: parsed.totalRows,
            },
            import_id: null,
            created_count: 0,
            created_user_ids: [],
          };
          if (dryRun || errors.length > 0) {
            return report;
          }

          const institutionName = await this.requireInstitutionName(
            tx,
            institutionId,
          );
          const now = new Date();
          const invitationExpiresAt = new Date(
            now.getTime() + INVITATION_TTL_MS,
          );
          const prepared = parsed.rows.map(({ line, row }) => {
            const guardian = guardianByLine.get(line);
            if (guardian === undefined) {
              // Unreachable: guardian errors reject the batch above.
              throw new Error("bulk import row missing guardian state");
            }
            return {
              line,
              row,
              guardian,
              userId: randomUUID(),
              rawToken: generateSingleUseToken(),
              mfaRequired: row.initial_roles.some((role) =>
                MANDATORY_MFA_ROLES.includes(role),
              ),
              departmentId:
                row.department_code === null
                  ? null
                  : (departmentByCode.get(
                      row.department_code.toUpperCase(),
                    )?.id ?? null),
            };
          });

          await tx.users.createMany({
            data: prepared.map((entry) => ({
              id: entry.userId,
              institution_id: institutionId,
              is_platform_admin: false,
              full_name: entry.row.full_name,
              email: entry.row.email,
              institutional_id_number: entry.row.institutional_id,
              primary_department_id: entry.departmentId,
              account_status: UserAccountStatus.INVITED,
              is_under_18: entry.guardian.isUnder18,
              guardian_name: entry.guardian.guardianName,
              guardian_email: entry.guardian.guardianEmail,
              guardian_consent_status: entry.guardian
                .guardianConsentStatus as guardian_consent_status_enum,
              mfa_required: entry.mfaRequired,
              invitation_token_hash: hashSingleUseToken(entry.rawToken),
              invitation_expires_at: invitationExpiresAt,
              created_at: now,
              updated_at: now,
            })),
          });
          await tx.user_role_assignments.createMany({
            data: prepared.flatMap((entry) =>
              entry.row.initial_roles.map((role) => ({
                institution_id: institutionId,
                user_id: entry.userId,
                role_code: role as role_code_enum,
                assigned_by_user_id: actor.userId,
              })),
            ),
          });
          await tx.transactional_outbox_events.createMany({
            data: prepared.map((entry) => ({
              institution_id: institutionId,
              event_type: INSTITUTIONAL_USER_INVITATION_EVENT,
              aggregate_type: "user",
              aggregate_id: entry.userId,
              payload_jsonb: {
                institution_id: institutionId,
                institution_name: institutionName,
                email: entry.row.email,
                full_name: entry.row.full_name,
                token_encrypted: this.deps.payloadCipher.encrypt(
                  entry.rawToken,
                  `${entry.userId}|${INSTITUTIONAL_USER_INVITATION_EVENT}`,
                ),
                expires_at_utc: invitationExpiresAt.toISOString(),
                mfa_required: entry.mfaRequired,
              } satisfies Prisma.InputJsonObject,
            })),
          });

          const importId = randomUUID();
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USERS_BULK_IMPORTED,
            targetEntityType: "institution_user_import",
            targetEntityId: importId,
            resultingState: {
              total_rows: parsed.totalRows,
              created_count: prepared.length,
              created_user_ids: prepared.map((entry) => entry.userId),
              counted_users_before: countedUsers,
              capacity_limit: limit,
            },
          });

          return {
            ...report,
            import_id: importId as BulkImportReportWire["import_id"],
            created_count: prepared.length,
            created_user_ids: prepared.map(
              (entry) => entry.userId,
            ) as BulkImportReportWire["created_user_ids"],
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

  // -------------------------------------------------------------------------
  // Profile update (FR-041, FR-042)
  // -------------------------------------------------------------------------

  async updateUser(
    command: UpdateInstitutionUserCommand,
  ): Promise<UpdateInstitutionUserResult> {
    assertTenantScope(command);
    const { institutionId, actor, userId, body } = command;

    let staleIdentifiers: string[] = [];
    try {
      const wire = await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          if (body.email !== undefined) {
            await this.acquireEmailLock(tx, body.email);
          }
          const existing = await this.requireUser(tx, institutionId, userId);

          if (
            body.email !== undefined &&
            body.email.toLowerCase() !== existing.email.toLowerCase()
          ) {
            const clash = await tx.users.findFirst({
              where: { email: body.email, id: { not: userId } },
              select: { id: true },
            });
            if (clash !== null) {
              throw emailInUse();
            }
          }
          if (
            body.institutional_id_number !== undefined &&
            body.institutional_id_number.toLowerCase() !==
              (existing.institutional_id_number ?? "").toLowerCase()
          ) {
            const clash = await tx.users.findFirst({
              where: {
                institution_id: institutionId,
                institutional_id_number: body.institutional_id_number,
                id: { not: userId },
              },
              select: { id: true },
            });
            if (clash !== null) {
              throw institutionalIdInUse();
            }
          }
          if (
            body.primary_department_id !== undefined &&
            body.primary_department_id !== null
          ) {
            await this.assertDepartmentUsable(
              tx,
              institutionId,
              body.primary_department_id,
            );
          }

          // Guardian merge: turning 18 clears guardian data by default;
          // becoming under-18 defaults consent to PENDING_VERIFICATION.
          // Explicitly supplied inconsistent fields still fail validation.
          const turningAdult =
            body.is_under_18 === false && existing.is_under_18;
          const guardian = resolveGuardianState({
            isUnder18: body.is_under_18 ?? existing.is_under_18,
            guardianName:
              body.guardian_name !== undefined
                ? body.guardian_name
                : turningAdult
                  ? null
                  : existing.guardian_name,
            guardianEmail:
              body.guardian_email !== undefined
                ? body.guardian_email
                : turningAdult
                  ? null
                  : existing.guardian_email,
            guardianConsentStatus:
              body.guardian_consent_status ??
              (turningAdult
                ? GuardianConsentStatus.NOT_REQUIRED_ADULT
                : (existing.guardian_consent_status as GuardianConsentStatus)),
          });

          const emailChanged =
            body.email !== undefined &&
            body.email.toLowerCase() !== existing.email.toLowerCase();
          const institutionalIdChanged =
            body.institutional_id_number !== undefined &&
            body.institutional_id_number.toLowerCase() !==
              (existing.institutional_id_number ?? "").toLowerCase();
          staleIdentifiers = [
            ...(emailChanged ? [existing.email] : []),
            ...(institutionalIdChanged &&
            existing.institutional_id_number !== null
              ? [existing.institutional_id_number]
              : []),
          ];

          const now = new Date();
          const reissueInvitation =
            emailChanged &&
            existing.account_status === UserAccountStatus.INVITED;
          const rawToken = reissueInvitation
            ? generateSingleUseToken()
            : null;
          const invitationExpiresAt =
            rawToken === null
              ? null
              : new Date(now.getTime() + INVITATION_TTL_MS);

          const updated = await tx.users.update({
            where: { id: userId },
            data: {
              ...(body.full_name !== undefined
                ? { full_name: body.full_name }
                : {}),
              ...(body.email !== undefined ? { email: body.email } : {}),
              ...(body.institutional_id_number !== undefined
                ? { institutional_id_number: body.institutional_id_number }
                : {}),
              ...(body.primary_department_id !== undefined
                ? { primary_department_id: body.primary_department_id }
                : {}),
              is_under_18: guardian.isUnder18,
              guardian_name: guardian.guardianName,
              guardian_email: guardian.guardianEmail,
              guardian_consent_status:
                guardian.guardianConsentStatus as guardian_consent_status_enum,
              // An email change invalidates credentials addressed to the old
              // mailbox: any outstanding reset link dies, and an INVITED
              // user's invitation is reissued to the new address (the old
              // activation link stops working).
              ...(emailChanged
                ? {
                    password_reset_token_hash: null,
                    password_reset_expires_at: null,
                  }
                : {}),
              ...(rawToken !== null && invitationExpiresAt !== null
                ? {
                    invitation_token_hash: hashSingleUseToken(rawToken),
                    invitation_expires_at: invitationExpiresAt,
                  }
                : {}),
              updated_at: now,
            },
            select: USER_SELECT,
          });

          if (rawToken !== null && invitationExpiresAt !== null) {
            const institutionName = await this.requireInstitutionName(
              tx,
              institutionId,
            );
            await this.enqueueInvitation(tx, {
              institutionId,
              institutionName,
              userId,
              email: updated.email,
              fullName: updated.full_name,
              rawToken,
              expiresAt: invitationExpiresAt,
              mfaRequired: updated.mfa_required,
            });
          }

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_UPDATED,
            targetEntityId: userId,
            previousState: userSnapshot(existing),
            resultingState: {
              ...userSnapshot(updated),
              invitation_reissued: reissueInvitation,
            },
          });

          return this.serializeOne(tx, institutionId, updated);
        },
      );
      // Lockout counters keyed by the old login identifiers are stale.
      await this.clearLockoutIdentifiers(staleIdentifiers, actor.ip, false);
      return wire;
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Role replacement (F-14, FR-045–FR-048, AC-F14-01…03)
  // -------------------------------------------------------------------------

  /**
   * `PUT /institution/users/{id}/roles` — full replacement of the target's
   * institutional role set. The desired set arrives validated (non-empty,
   * institutional roles only, STUDENT exclusivity); assign/revoke are the
   * diff against the ACTIVE assignments. Revocation archives the assignment
   * row, re-assignment reactivates it — history is never deleted.
   *
   * Everything runs under the lifecycle lock, so concurrent demotions
   * serialize and the last-active-IA guard cannot be raced; the actor's own
   * IA assignment is re-checked inside the lock, so an admin demoted by a
   * concurrent request cannot still mutate roles. `INVITED` users may be
   * re-roled (correcting initial roles before activation); `DEACTIVATED`
   * users may not (history preserved, no reactivation endpoint yet).
   *
   * Session effect (FR-227): any removal, or granting an MFA-mandatory role
   * (FR-048), revokes the target's DB sessions in-transaction and drops the
   * Redis copies after commit — a revoked role loses access immediately,
   * and a newly granted IA/Coordinator must re-authenticate through the MFA
   * gate (a pre-grant academic session must not survive an IA grant, BR-25).
   * Pure additions of non-mandatory roles are picked up at next login
   * (existing F-65 behaviour) and cannot be exercised before then. An
   * unchanged set is a no-op: no audit record, no session revocation.
   * `mfa_required` is sticky: granting IA/Coordinator sets it, revoking
   * never clears it (approved Slice 3 default).
   */
  async updateUserRoles(
    command: ReplaceInstitutionUserRolesCommand,
  ): Promise<ReplaceInstitutionUserRolesResult> {
    assertTenantScope(command);
    const { institutionId, actor, userId, body } = command;
    const desiredRoles = [...body.roles].sort(
      (a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b),
    );

    const { wire, revokedSessionIds } =
      await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);

          // The PEP checked the actor's session at request start; re-check
          // the assignment under the lock so a concurrent demotion of the
          // actor takes effect before this mutation, not after it.
          const actorAssignment =
            await tx.user_role_assignments.findFirst({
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
          if (actorAssignment === null || actorRow === null) {
            throw new AppError(
              ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
              "Role changes require an active INSTITUTIONAL_ADMIN assignment (F-14).",
            );
          }

          const target = await this.requireUser(tx, institutionId, userId);
          if (target.account_status === UserAccountStatus.DEACTIVATED) {
            throw validationError(
              "user_id",
              "Roles cannot be changed for a deactivated user.",
            );
          }

          const assignments = await tx.user_role_assignments.findMany({
            where: { institution_id: institutionId, user_id: userId },
            select: { id: true, role_code: true, status: true },
          });
          const currentRoles = assignments
            .filter((row) => row.status === "ACTIVE")
            .map((row) => row.role_code as InstitutionalRoleCode)
            .sort((a, b) => ROLE_ORDER.indexOf(a) - ROLE_ORDER.indexOf(b));
          const addedRoles = desiredRoles.filter(
            (role) => !currentRoles.includes(role),
          );
          const removedRoles = currentRoles.filter(
            (role) => !desiredRoles.includes(role),
          );
          const mfaRequiredAfter =
            target.mfa_required ||
            desiredRoles.some((role) =>
              MANDATORY_MFA_ROLES.includes(role),
            );

          if (
            addedRoles.length === 0 &&
            removedRoles.length === 0 &&
            mfaRequiredAfter === target.mfa_required
          ) {
            return {
              wire: await this.serializeOne(tx, institutionId, target),
              revokedSessionIds: [] as string[],
            };
          }

          if (removedRoles.includes(RoleCode.INSTITUTIONAL_ADMIN)) {
            if (userId === actor.userId) {
              throw validationError(
                "roles",
                "Institutional Admins cannot remove their own INSTITUTIONAL_ADMIN role (F-14).",
              );
            }
            if (target.account_status === UserAccountStatus.ACTIVE) {
              const iaAssignments =
                await tx.user_role_assignments.findMany({
                  where: {
                    institution_id: institutionId,
                    role_code:
                      RoleCode.INSTITUTIONAL_ADMIN as role_code_enum,
                    status: "ACTIVE",
                  },
                  select: { user_id: true },
                });
              const activeIaCount = await tx.users.count({
                where: {
                  institution_id: institutionId,
                  id: { in: iaAssignments.map((row) => row.user_id) },
                  account_status: UserAccountStatus.ACTIVE,
                },
              });
              if (activeIaCount <= 1) {
                throw validationError(
                  "roles",
                  "The last remaining active Institutional Admin cannot be demoted (F-14).",
                );
              }
            }
          }

          if (removedRoles.includes(RoleCode.PROJECT_COORDINATOR)) {
            const activeAppointments =
              await tx.coordinator_appointments.count({
                where: {
                  institution_id: institutionId,
                  user_id: userId,
                  status: "ACTIVE",
                },
              });
            if (activeAppointments > 0) {
              throw validationError(
                "roles",
                "PROJECT_COORDINATOR cannot be removed while active coordinator appointments exist; revoke the appointments first (F-15).",
              );
            }
          }

          if (removedRoles.includes(RoleCode.PROJECT_SUPERVISOR)) {
            const supervisorRecord =
              await tx.supervisor_records.findFirst({
                where: { institution_id: institutionId, user_id: userId },
                select: { eligibility_status: true },
              });
            if (
              supervisorRecord !== null &&
              supervisorRecord.eligibility_status !== "INACTIVE"
            ) {
              throw validationError(
                "roles",
                "PROJECT_SUPERVISOR cannot be removed while a supervisor record is AVAILABLE or UNAVAILABLE_ON_LEAVE; set the record INACTIVE first (F-16).",
              );
            }
          }

          const now = new Date();
          const assignmentByRole = new Map(
            assignments.map((row) => [row.role_code, row]),
          );
          for (const role of addedRoles) {
            const existing = assignmentByRole.get(
              role as role_code_enum,
            );
            if (existing !== undefined) {
              // Re-assignment reactivates the archived row, preserving the
              // (institution, user, role) history instead of a second row.
              await tx.user_role_assignments.update({
                where: { id: existing.id },
                data: {
                  status: "ACTIVE",
                  assigned_by_user_id: actor.userId,
                  assigned_at: now,
                  revoked_at: null,
                },
              });
            } else {
              await tx.user_role_assignments.create({
                data: {
                  institution_id: institutionId,
                  user_id: userId,
                  role_code: role as role_code_enum,
                  assigned_by_user_id: actor.userId,
                  assigned_at: now,
                },
              });
            }
          }
          if (removedRoles.length > 0) {
            await tx.user_role_assignments.updateMany({
              where: {
                institution_id: institutionId,
                user_id: userId,
                role_code: {
                  in: removedRoles as role_code_enum[],
                },
                status: "ACTIVE",
              },
              data: { status: "ARCHIVED", revoked_at: now },
            });
          }

          const updated = await tx.users.update({
            where: { id: userId },
            data: { mfa_required: mfaRequiredAfter, updated_at: now },
            select: USER_SELECT,
          });

          const grantsMandatoryMfaRole = addedRoles.some((role) =>
            MANDATORY_MFA_ROLES.includes(role),
          );
          let revokedSessionIds: string[] = [];
          if (removedRoles.length > 0 || grantsMandatoryMfaRole) {
            const sessions = await tx.user_sessions.findMany({
              where: { user_id: userId, is_revoked: false },
              select: { id: true },
            });
            revokedSessionIds = sessions.map((session) => session.id);
            if (revokedSessionIds.length > 0) {
              await tx.user_sessions.updateMany({
                where: { user_id: userId, is_revoked: false },
                data: {
                  is_revoked: true,
                  revoked_reason: ROLE_REVOKED_REASON,
                },
              });
            }
          }

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_ROLES_UPDATED,
            targetEntityId: userId,
            previousState: {
              roles: [...currentRoles],
              mfa_required: target.mfa_required,
              account_status: target.account_status,
            },
            resultingState: {
              roles: [...desiredRoles],
              added_roles: [...addedRoles],
              removed_roles: [...removedRoles],
              mfa_required: mfaRequiredAfter,
              account_status: target.account_status,
              revoked_session_count: revokedSessionIds.length,
            },
          });

          return {
            wire: await this.serializeOne(tx, institutionId, updated),
            revokedSessionIds,
          };
        },
      );

    await this.dropRuntimeSessionState(revokedSessionIds);
    return wire;
  }

  // -------------------------------------------------------------------------
  // Deactivate (FR-043, AC-F13-02)
  // -------------------------------------------------------------------------

  async deactivateUser(
    command: DeactivateInstitutionUserCommand,
  ): Promise<DeactivateInstitutionUserResult> {
    assertTenantScope(command);
    const { institutionId, actor, userId } = command;
    if (userId === actor.userId) {
      throw validationError(
        "user_id",
        "Institutional Admins cannot deactivate their own account (F-13).",
      );
    }

    const { wire, revokedSessionIds } =
      await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          const target = await this.requireUser(tx, institutionId, userId);
          if (target.account_status === UserAccountStatus.DEACTIVATED) {
            throw validationError(
              "user_id",
              "Institutional user is already deactivated.",
            );
          }

          if (target.account_status === UserAccountStatus.ACTIVE) {
            const iaAssignments = await tx.user_role_assignments.findMany({
              where: {
                institution_id: institutionId,
                role_code: RoleCode.INSTITUTIONAL_ADMIN as role_code_enum,
                status: "ACTIVE",
              },
              select: { user_id: true },
            });
            const iaUserIds = iaAssignments.map((row) => row.user_id);
            if (iaUserIds.includes(userId)) {
              const activeIaCount = await tx.users.count({
                where: {
                  institution_id: institutionId,
                  id: { in: iaUserIds },
                  account_status: UserAccountStatus.ACTIVE,
                },
              });
              if (activeIaCount <= 1) {
                throw validationError(
                  "user_id",
                  "The last remaining active Institutional Admin cannot be deactivated.",
                );
              }
            }
          }

          const sessions = await tx.user_sessions.findMany({
            where: { user_id: userId, is_revoked: false },
            select: { id: true },
          });
          if (sessions.length > 0) {
            await tx.user_sessions.updateMany({
              where: { user_id: userId, is_revoked: false },
              data: {
                is_revoked: true,
                revoked_reason: DEACTIVATED_REVOKE_REASON,
              },
            });
          }

          // History is preserved (FR-043): only status and live credentials
          // change — role assignments, submissions and audit rows stay.
          const updated = await tx.users.update({
            where: { id: userId },
            data: {
              account_status: UserAccountStatus.DEACTIVATED,
              invitation_token_hash: null,
              invitation_expires_at: null,
              password_reset_token_hash: null,
              password_reset_expires_at: null,
              updated_at: new Date(),
            },
            select: USER_SELECT,
          });

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_DEACTIVATED,
            targetEntityId: userId,
            previousState: { account_status: target.account_status },
            resultingState: {
              account_status: updated.account_status,
              revoked_session_count: sessions.length,
            },
          });

          return {
            wire: await this.serializeOne(tx, institutionId, updated),
            revokedSessionIds: sessions.map((session) => session.id),
          };
        },
      );

    await this.dropRuntimeSessionState(revokedSessionIds);
    return wire;
  }

  // -------------------------------------------------------------------------
  // Recovery assist (FR-044)
  // -------------------------------------------------------------------------

  async recoveryAssist(
    command: RecoveryAssistCommand,
  ): Promise<RecoveryAssistResult> {
    assertTenantScope(command);
    const { institutionId, actor, userId, body } = command;

    // Resolve the target and the effective action first: CLEAR_LOCKOUT's
    // real effect is in Redis, so it is applied (strictly) before the audit
    // transaction records it; the email actions are transactional.
    const target = await this.deps.runInTenantTransaction(
      command.tenantContext,
      (tx) => this.requireUser(tx, institutionId, userId),
    );
    if (target.account_status === UserAccountStatus.DEACTIVATED) {
      throw validationError(
        "user_id",
        "Recovery assist is not available for a deactivated user.",
      );
    }
    const action =
      body.action ??
      (target.account_status === UserAccountStatus.INVITED
        ? "RESEND_INVITATION"
        : "PASSWORD_RESET");
    if (
      action === "RESEND_INVITATION" &&
      target.account_status !== UserAccountStatus.INVITED
    ) {
      throw validationError(
        "action",
        "RESEND_INVITATION only applies to an INVITED user; use PASSWORD_RESET for an active account.",
      );
    }
    if (
      action !== "RESEND_INVITATION" &&
      target.account_status !== UserAccountStatus.ACTIVE
    ) {
      throw validationError(
        "action",
        `${action} only applies to an ACTIVE user; use RESEND_INVITATION for an invited account.`,
      );
    }

    const identifiers = [
      target.email,
      ...(target.institutional_id_number !== null
        ? [target.institutional_id_number]
        : []),
    ];

    if (action === "CLEAR_LOCKOUT") {
      await this.clearLockoutIdentifiers(identifiers, actor.ip, true);
      await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx, institutionId);
          const current = await this.requireUser(tx, institutionId, userId);
          if (current.account_status !== UserAccountStatus.ACTIVE) {
            throw validationError(
              "user_id",
              "Recovery assist is not available for this user.",
            );
          }
          await tx.users.update({
            where: { id: userId },
            data: {
              failed_login_attempts: 0,
              locked_until: null,
              updated_at: new Date(),
            },
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_RECOVERY_ASSISTED,
            targetEntityId: userId,
            resultingState: {
              action_taken: "LOCKOUT_CLEARED",
              account_status: current.account_status,
            },
          });
        },
      );
      return {
        user_id: userId as RecoveryAssistResult["user_id"],
        account_status: UserAccountStatus.ACTIVE,
        action_taken: "LOCKOUT_CLEARED",
        expires_at_utc: null,
      };
    }

    const result = await this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await this.acquireLifecycleLock(tx, institutionId);
        const current = await this.requireUser(tx, institutionId, userId);
        const now = new Date();
        const rawToken = generateSingleUseToken();

        if (action === "RESEND_INVITATION") {
          if (current.account_status !== UserAccountStatus.INVITED) {
            throw validationError(
              "action",
              "RESEND_INVITATION only applies to an INVITED user.",
            );
          }
          const expiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
          await tx.users.update({
            where: { id: userId },
            data: {
              invitation_token_hash: hashSingleUseToken(rawToken),
              invitation_expires_at: expiresAt,
              updated_at: now,
            },
          });
          const institutionName = await this.requireInstitutionName(
            tx,
            institutionId,
          );
          await this.enqueueInvitation(tx, {
            institutionId,
            institutionName,
            userId,
            email: current.email,
            fullName: current.full_name,
            rawToken,
            expiresAt,
            mfaRequired: current.mfa_required,
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_RECOVERY_ASSISTED,
            targetEntityId: userId,
            resultingState: {
              action_taken: "INVITATION_RESENT",
              account_status: current.account_status,
              expires_at_utc: expiresAt.toISOString(),
            },
          });
          return {
            user_id: userId as RecoveryAssistResult["user_id"],
            account_status: UserAccountStatus.INVITED,
            action_taken: "INVITATION_RESENT" as const,
            expires_at_utc: expiresAt.toISOString(),
          };
        }

        // PASSWORD_RESET: same token + outbox shape as the self-service
        // F-64 flow, so the existing reset endpoint and template apply.
        if (current.account_status !== UserAccountStatus.ACTIVE) {
          throw validationError(
            "action",
            "PASSWORD_RESET only applies to an ACTIVE user.",
          );
        }
        const expiresAt = new Date(
          now.getTime() + this.deps.passwordResetTokenTtlMinutes * 60_000,
        );
        await tx.users.update({
          where: { id: userId },
          data: {
            password_reset_token_hash: hashSingleUseToken(rawToken),
            password_reset_expires_at: expiresAt,
            failed_login_attempts: 0,
            locked_until: null,
            updated_at: now,
          },
        });
        const tokenEnvelope = this.deps.payloadCipher.encrypt(
          rawToken,
          `${userId}|${AUTH_PASSWORD_RESET_REQUESTED_EVENT}`,
        );
        await tx.transactional_outbox_events.create({
          data: {
            institution_id: institutionId,
            event_type: AUTH_PASSWORD_RESET_REQUESTED_EVENT,
            aggregate_type: "user",
            aggregate_id: userId,
            payload_jsonb: {
              email: current.email,
              full_name: current.full_name,
              token_encrypted: tokenEnvelope,
              expires_at_utc: expiresAt.toISOString(),
            } satisfies Prisma.InputJsonObject,
          },
        });
        await this.audit(tx, {
          institutionId,
          actor,
          actionCode: AUDIT_ACTIONS.INSTITUTIONAL_USER_RECOVERY_ASSISTED,
          targetEntityId: userId,
          resultingState: {
            action_taken: "PASSWORD_RESET_EMAIL_QUEUED",
            account_status: current.account_status,
            expires_at_utc: expiresAt.toISOString(),
          },
        });
        return {
          user_id: userId as RecoveryAssistResult["user_id"],
          account_status: UserAccountStatus.ACTIVE,
          action_taken: "PASSWORD_RESET_EMAIL_QUEUED" as const,
          expires_at_utc: expiresAt.toISOString(),
        };
      },
    );

    // A reset link is useless while the identifier stays locked out
    // (SEC-05); clearing is best-effort here because the email is queued.
    if (action === "PASSWORD_RESET") {
      await this.clearLockoutIdentifiers(identifiers, actor.ip, false);
    }
    return result;
  }

  /**
   * Clears the Redis login-lockout counters for the given login identifiers
   * (email / institutional ID, lower-cased as login keys them). The shared
   * IP window is never touched — `recordSuccess` deletes only the
   * identifier dimension. Strict mode surfaces Redis failure as a retryable
   * 503; best-effort mode logs and continues.
   */
  private async clearLockoutIdentifiers(
    identifiers: string[],
    actorIp: string | null,
    strict: boolean,
  ): Promise<void> {
    for (const identifier of identifiers) {
      try {
        await this.deps.loginProtection.recordSuccess({
          ip: actorIp ?? "unknown",
          identifier: identifier.toLowerCase(),
        });
      } catch (error) {
        if (strict) {
          baseLogger.error(
            { err: error, module: "institution" },
            "Failed to clear login lockout during recovery assist",
          );
          throw new AppError(
            ERROR_CODES.SERVICE_UNAVAILABLE,
            "The login lockout could not be cleared. Please try again.",
          );
        }
        baseLogger.warn(
          { err: error, module: "institution" },
          "Failed to clear stale login lockout counters",
        );
      }
    }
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
}

/** Exported for tests. */
export const INSTITUTIONAL_USER_INVITATION_EVENT_TYPE =
  INSTITUTIONAL_USER_INVITATION_EVENT;
export const INSTITUTIONAL_USER_INVITATION_TTL_MS = INVITATION_TTL_MS;
