import { Prisma } from "../../generated/prisma/client.js";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { baseLogger } from "../../infrastructure/logging/logger.js";
import { PLATFORM_ADMIN_INVITATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import {
  generateSingleUseToken,
  hashSingleUseToken,
} from "../auth/auth.token.js";
import type { PlatformDependencies } from "./deps.js";
import {
  serializePlatformAdmin,
  type PlatformAdminListWire,
  type PlatformAdminRow,
  type PlatformAdminWire,
} from "./platform-admin.serializer.js";
import type {
  BootstrapPlatformAdminCommand,
  BootstrapPlatformAdminResult,
  DeactivatePlatformAdminCommand,
  InvitePlatformAdminCommand,
} from "./platform.types.js";

/**
 * Platform Administrator Management (F-05, FR-018–FR-021) plus the
 * env-driven bootstrap of the first admin (next-slice plan Step 1).
 *
 * Platform admins are tenant-less `users` rows (`is_platform_admin = TRUE`,
 * `institution_id IS NULL`, `mfa_required = TRUE` — enforced by
 * `chk_platform_vs_tenant_user`), so no role-assignment row exists for them:
 * login derives `PLATFORM_ADMIN` from the flag, activation preserves
 * `mfa_required`, and the PEP blocks platform routes until MFA enrolment and
 * verification complete (FR-019, SEC-06). This service only provisions and
 * retires the accounts; F-64/F-65 own activation, login and MFA.
 *
 * Every mutation writes its audit row and any outbox invitation inside the
 * same transaction (BR-28, AGENTS.md §3.5/§3.6). Bootstrap, invite and
 * deactivate serialize on one advisory lock so the "first admin" and
 * "last active admin" checks cannot race.
 */

/** Invitation lifetime, matching the F-01 onboarding invitation. */
const INVITATION_TTL_MS = 72 * 60 * 60 * 1000;

/** Reason recorded on sessions revoked by an F-05 deactivation (FR-020). */
const DEACTIVATED_REVOKE_REASON = "PLATFORM_ADMIN_DEACTIVATED";

/**
 * Transaction-scoped advisory lock serializing platform-admin lifecycle
 * mutations. Without it, two concurrent deactivations could each observe
 * two ACTIVE admins and leave zero, and two bootstrap runs could both pass
 * the existence check (the unique email index would still stop a same-email
 * pair, but not two different emails).
 */
const PLATFORM_ADMIN_LOCK_KEY = "clario:platform-admin-lifecycle";

const ADMIN_SELECT = {
  id: true,
  full_name: true,
  email: true,
  account_status: true,
  mfa_required: true,
  mfa_enrolled: true,
  last_login_at: true,
  invitation_expires_at: true,
  created_at: true,
} as const;

function adminNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Platform admin not found.",
  );
}

function emailInUse(): AppError {
  return new AppError(
    ERROR_CODES.VALIDATION_ERROR,
    "An account with this email already exists.",
    [{ field: "email", message: "email is already in use." }],
  );
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

/**
 * Maps a unique-constraint race (platform-admin email CITEXT index) onto the
 * same field error the pre-check raises. Prisma 7 with a driver adapter
 * nests the database message under `meta.driverAdapterError`, mirroring the
 * F-01 institution service.
 */
function uniqueViolationToEmailError(error: unknown): AppError | null {
  if (
    !(
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
  ) {
    return null;
  }
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const driverAdapterError = meta["driverAdapterError"] as
    | Record<string, unknown>
    | undefined;
  const cause = driverAdapterError?.["cause"] as
    | Record<string, unknown>
    | undefined;
  const haystack = [
    String(cause?.["originalMessage"] ?? ""),
    error.message,
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes("email") ? emailInUse() : null;
}

export interface PlatformAdminServiceDeps {
  dependencies: PlatformDependencies;
}

export class PlatformAdminService {
  private readonly deps: PlatformDependencies;

  constructor(deps: PlatformAdminServiceDeps) {
    this.deps = deps.dependencies;
  }

  /**
   * Creates the first Platform Admin from env configuration (Step 1).
   *
   * Idempotent and refusal-safe: if any `ACTIVE` or `INVITED` platform
   * admin already exists this is a no-op — it never mints a second
   * bootstrap admin and never resets or re-invites an existing one. If only
   * `DEACTIVATED` admins remain, bootstrap may run again as the recovery
   * path (the new email must still be unused). The account is `INVITED`
   * with a one-time activation token delivered via the outbox; activation
   * and MFA enrolment go through F-64/F-65.
   */
  async bootstrapPlatformAdmin(
    command: BootstrapPlatformAdminCommand,
  ): Promise<BootstrapPlatformAdminResult> {
    const { fullName, email } = command;

    try {
      return await this.deps.prisma.$transaction(async (tx) => {
        await this.acquireLifecycleLock(tx);

        const existing = await tx.users.findFirst({
          where: {
            is_platform_admin: true,
            account_status: { in: ["ACTIVE", "INVITED"] },
          },
          select: { id: true },
        });
        if (existing !== null) {
          return { status: "already_exists" as const, admin: null };
        }

        const admin = await this.createInvitedAdmin(tx, {
          fullName,
          email,
          invitationKind: "BOOTSTRAP",
        });

        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: null,
          actorRole: "SYSTEM",
          actorIp: null,
          institutionId: null,
          actionCode: AUDIT_ACTIONS.PLATFORM_ADMIN_BOOTSTRAPPED,
          targetEntityType: "users",
          targetEntityId: admin.id,
          resultingState: {
            id: admin.id,
            email: admin.email,
            account_status: admin.account_status,
          },
          outcome: "SUCCESS",
        });

        return {
          status: "created" as const,
          admin: serializePlatformAdmin(admin),
        };
      });
    } catch (error) {
      const fieldError = uniqueViolationToEmailError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }
  }

  /** `GET /platform/admins` (F-05 §D): every admin, oldest first. */
  async listPlatformAdmins(): Promise<PlatformAdminListWire> {
    const rows = await this.deps.prisma.users.findMany({
      where: { is_platform_admin: true },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
      select: ADMIN_SELECT,
    });
    return { items: rows.map(serializePlatformAdmin) };
  }

  /**
   * `POST /platform/admins/invite` (FR-018). The duplicate check spans
   * **all** accounts, not just platform admins: login resolves an email
   * identifier across tenants and fails on ambiguity, so a platform admin
   * sharing an email with a tenant user could never sign in. The caller is
   * an authenticated admin who can list admins, so a precise field error
   * leaks nothing (unlike the unauthenticated F-64 surfaces).
   */
  async invitePlatformAdmin(
    command: InvitePlatformAdminCommand,
  ): Promise<PlatformAdminWire> {
    const { body, actor, tenantContext } = command;

    try {
      const admin = await this.deps.runInTenantTransaction(
        tenantContext,
        async (tx) => {
          await this.acquireLifecycleLock(tx);

          const duplicate = await tx.users.findFirst({
            where: { email: body.email },
            select: { id: true },
          });
          if (duplicate !== null) {
            throw emailInUse();
          }

          const created = await this.createInvitedAdmin(tx, {
            fullName: body.full_name,
            email: body.email,
            invitationKind: "INVITE",
          });

          await this.deps.auditWriter.appendAuditRecord(tx, {
            actorUserId: actor.userId,
            actorRole: actor.activeRole,
            actorIp: actor.ip,
            institutionId: null,
            actionCode: AUDIT_ACTIONS.PLATFORM_ADMIN_INVITED,
            targetEntityType: "users",
            targetEntityId: created.id,
            resultingState: {
              id: created.id,
              email: created.email,
              account_status: created.account_status,
            },
            outcome: "SUCCESS",
          });

          return created;
        },
      );
      return serializePlatformAdmin(admin);
    } catch (error) {
      const fieldError = uniqueViolationToEmailError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }
  }

  /**
   * `POST /platform/admins/{user_id}/deactivate` (FR-020, FR-021).
   *
   * Self-deactivation and deactivating the last `ACTIVE` admin are blocked
   * (AC-F05-02). Deactivating an `INVITED` admin is allowed and clears the
   * pending invitation token so the link can never activate. Session rows
   * are revoked inside the transaction; the Redis runtime copies are
   * dropped after commit (best effort — the next request cross-checks the
   * revoked row and fails closed, as with password reset).
   */
  async deactivatePlatformAdmin(
    command: DeactivatePlatformAdminCommand,
  ): Promise<PlatformAdminWire> {
    const { userId, actor, tenantContext } = command;

    if (userId === actor.userId) {
      throw validationError(
        "user_id",
        "Administrators cannot deactivate their own account.",
      );
    }

    const { admin, revokedSessionIds } =
      await this.deps.runInTenantTransaction(tenantContext, async (tx) => {
        await this.acquireLifecycleLock(tx);

        const target = await tx.users.findFirst({
          where: { id: userId, is_platform_admin: true },
          select: ADMIN_SELECT,
        });
        if (target === null) {
          throw adminNotFound();
        }
        if (target.account_status === "DEACTIVATED") {
          throw validationError(
            "user_id",
            "Platform admin is already deactivated.",
          );
        }

        if (target.account_status === "ACTIVE") {
          const activeCount = await tx.users.count({
            where: {
              is_platform_admin: true,
              account_status: "ACTIVE",
            },
          });
          if (activeCount <= 1) {
            throw validationError(
              "user_id",
              "The last remaining active platform administrator cannot be deactivated.",
            );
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

        const updated = await tx.users.update({
          where: { id: userId },
          data: {
            account_status: "DEACTIVATED",
            invitation_token_hash: null,
            invitation_expires_at: null,
            updated_at: new Date(),
          },
          select: ADMIN_SELECT,
        });

        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId: null,
          actionCode: AUDIT_ACTIONS.PLATFORM_ADMIN_DEACTIVATED,
          targetEntityType: "users",
          targetEntityId: userId,
          previousState: { account_status: target.account_status },
          resultingState: {
            account_status: updated.account_status,
            revoked_session_count: sessions.length,
          },
          outcome: "SUCCESS",
        });

        return {
          admin: updated,
          revokedSessionIds: sessions.map((session) => session.id),
        };
      });

    await this.dropRuntimeSessionState(revokedSessionIds);
    return serializePlatformAdmin(admin);
  }

  /**
   * Inserts the `INVITED` platform-admin row and its outbox invitation in
   * the caller's transaction. Only the token digest is stored on the user;
   * the raw token travels as an encrypted envelope bound to the user and
   * event type (F-71), exactly like the F-01 onboarding invitation.
   */
  private async createInvitedAdmin(
    tx: Prisma.TransactionClient,
    input: {
      fullName: string;
      email: string;
      invitationKind: "BOOTSTRAP" | "INVITE";
    },
  ): Promise<PlatformAdminRow> {
    const now = new Date();
    const invitationExpiresAt = new Date(now.getTime() + INVITATION_TTL_MS);
    const rawToken = generateSingleUseToken();

    const admin = await tx.users.create({
      data: {
        institution_id: null,
        is_platform_admin: true,
        full_name: input.fullName,
        email: input.email,
        institutional_id_number: null,
        account_status: "INVITED",
        is_under_18: false,
        // Required by chk_platform_vs_tenant_user and SEC-06 (FR-019).
        mfa_required: true,
        invitation_token_hash: hashSingleUseToken(rawToken),
        invitation_expires_at: invitationExpiresAt,
        created_at: now,
        updated_at: now,
      },
      select: ADMIN_SELECT,
    });

    const tokenEnvelope = this.deps.payloadCipher.encrypt(
      rawToken,
      `${admin.id}|${PLATFORM_ADMIN_INVITATION_EVENT}`,
    );

    await tx.transactional_outbox_events.create({
      data: {
        institution_id: null,
        event_type: PLATFORM_ADMIN_INVITATION_EVENT,
        aggregate_type: "user",
        aggregate_id: admin.id,
        payload_jsonb: {
          email: input.email,
          full_name: input.fullName,
          token_encrypted: tokenEnvelope,
          expires_at_utc: invitationExpiresAt.toISOString(),
          invitation_kind: input.invitationKind,
        } satisfies Prisma.InputJsonObject,
      },
    });

    return admin;
  }

  private async acquireLifecycleLock(
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${PLATFORM_ADMIN_LOCK_KEY}))`;
  }

  private async dropRuntimeSessionState(
    sessionIds: string[],
  ): Promise<void> {
    for (const sessionId of sessionIds) {
      try {
        await this.deps.sessionStore.delete(sessionId);
      } catch (error) {
        baseLogger.warn(
          { err: error, module: "platform" },
          "Failed to delete runtime session state after platform admin deactivation",
        );
      }
    }
  }
}

/** Exported for tests and the bootstrap entrypoint. */
export const PLATFORM_ADMIN_INVITATION_EVENT_TYPE =
  PLATFORM_ADMIN_INVITATION_EVENT;
export const PLATFORM_ADMIN_INVITATION_TTL_MS = INVITATION_TTL_MS;
