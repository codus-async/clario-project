import { env } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { RedisLoginProtectionStore } from "../../infrastructure/auth/redis-login-protection.store.js";
import { RedisSessionStore } from "../../infrastructure/auth/redis-session.store.js";
import { appendAuditRecord } from "../../infrastructure/audit/audit-writer.js";
import { prisma } from "../../infrastructure/database/prisma.js";
import { withTenantTransaction } from "../../infrastructure/database/tenant-transaction.js";
import { redis } from "../../infrastructure/redis/redis.js";
import { PayloadCipher } from "../../infrastructure/security/payload-cipher.js";
import { resolveAuthConfig } from "../auth/auth.config.js";
import type {
  LoginProtectionStore,
  SessionStore,
} from "../auth/auth.ports.js";

/**
 * Composition root for the institution module (F-09–F-13). Every read and
 * write runs inside `runInTenantTransaction` (SET LOCAL role + GUCs), so
 * forced RLS scopes the hierarchy, role assignments and subscription to the
 * session's tenant (AGENTS.md §3.1); `users`/`user_sessions` are not
 * RLS-protected, so the F-13 service filters them by the session's
 * institution explicitly. Audit rows commit with the mutation.
 */
export interface InstitutionDependencies {
  prisma: PrismaClient;
  runInTenantTransaction: typeof withTenantTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
  /** AES-256-GCM envelope cipher for outbox-carried invitation/reset tokens (F-71). */
  payloadCipher: Pick<PayloadCipher, "encrypt">;
  /**
   * Runtime session state (Redis). F-13 deactivation revokes the DB session
   * rows in its transaction, then drops the runtime copies so the next
   * request fails closed immediately (FR-043).
   */
  sessionStore: Pick<SessionStore, "delete">;
  /**
   * Login lockout counters (Redis, SEC-05). Recovery-assist clears the
   * identifier dimension through `recordSuccess`, which deletes exactly the
   * failure/lock/level keys for that identifier and never the shared IP
   * window (FR-044).
   */
  loginProtection: Pick<LoginProtectionStore, "recordSuccess">;
  /** Lifetime of the recovery-assist password-reset token (F-64 config). */
  passwordResetTokenTtlMinutes: number;
}

export function createInstitutionDependencies(
  overrides: Partial<InstitutionDependencies> = {},
): InstitutionDependencies {
  const authConfig = resolveAuthConfig(env);
  const defaults: InstitutionDependencies = {
    prisma,
    runInTenantTransaction: withTenantTransaction,
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(env.OUTBOX_PAYLOAD_ENCRYPTION_KEY),
    sessionStore: new RedisSessionStore(redis),
    loginProtection: new RedisLoginProtectionStore(
      redis,
      authConfig.protection,
    ),
    passwordResetTokenTtlMinutes: authConfig.passwordResetTokenTtlMinutes,
  };

  return { ...defaults, ...overrides };
}

/** Process-wide singleton consumed by the institution router/service wiring. */
export const institutionDependencies: InstitutionDependencies =
  createInstitutionDependencies();
