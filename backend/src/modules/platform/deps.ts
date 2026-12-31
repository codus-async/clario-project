import { env } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { appendAuditRecord } from "../../infrastructure/audit/audit-writer.js";
import { prisma } from "../../infrastructure/database/prisma.js";
import { withTenantTransaction } from "../../infrastructure/database/tenant-transaction.js";
import { PayloadCipher } from "../../infrastructure/security/payload-cipher.js";

/**
 * Composition root for the F-01 platform module. It wires the shared Prisma
 * client, the tenant-transaction helper (RLS + `SET LOCAL ROLE`), the F-82
 * audit writer and the outbox payload cipher so the platform service can be
 * built without reaching for singletons directly.
 *
 * Every outbound write to a tenant table goes through
 * `runInTenantTransaction`; the `prisma` client is only for the non-RLS
 * `users` / `user_sessions` tables and cross-tenant reads under platform GUCs.
 */
export interface PlatformDependencies {
  prisma: PrismaClient;
  runInTenantTransaction: typeof withTenantTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
  /** AES-256-GCM envelope cipher for outbox-carried invitation tokens (F-71). */
  payloadCipher: Pick<PayloadCipher, "encrypt">;
}

export function createPlatformDependencies(
  overrides: Partial<PlatformDependencies> = {},
): PlatformDependencies {
  const defaults: PlatformDependencies = {
    prisma,
    runInTenantTransaction: withTenantTransaction,
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(env.OUTBOX_PAYLOAD_ENCRYPTION_KEY),
  };

  return { ...defaults, ...overrides };
}

/** Process-wide singleton consumed by the platform router/service wiring. */
export const platformDependencies: PlatformDependencies =
  createPlatformDependencies();
