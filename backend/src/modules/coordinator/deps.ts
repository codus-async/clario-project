import { env } from "../../config/env.js";
import type { PrismaClient } from "../../generated/prisma/client.js";
import { appendAuditRecord } from "../../infrastructure/audit/audit-writer.js";
import { prisma } from "../../infrastructure/database/prisma.js";
import { withTenantTransaction } from "../../infrastructure/database/tenant-transaction.js";
import { PayloadCipher } from "../../infrastructure/security/payload-cipher.js";

/**
 * Composition root for the coordinator module (Slice 4, Modules C/D).
 * Every read and write runs inside `runInTenantTransaction` (SET LOCAL
 * role + GUCs), so forced RLS scopes registrations, projects, groups,
 * topic proposals and supervision history to the session's tenant
 * (AGENTS.md §3.1); audit rows commit with the mutation and side effects
 * leave only through the transactional outbox (F-71). Steps 1–6 add their
 * services against these dependencies.
 */
export interface CoordinatorDependencies {
  prisma: PrismaClient;
  runInTenantTransaction: typeof withTenantTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
  /** AES-256-GCM envelope cipher for outbox-carried invitation tokens (F-71). */
  payloadCipher: Pick<PayloadCipher, "encrypt">;
}

export function createCoordinatorDependencies(
  overrides: Partial<CoordinatorDependencies> = {},
): CoordinatorDependencies {
  const defaults: CoordinatorDependencies = {
    prisma,
    runInTenantTransaction: withTenantTransaction,
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(env.OUTBOX_PAYLOAD_ENCRYPTION_KEY),
  };
  return { ...defaults, ...overrides };
}

/** Process-wide singleton consumed by the coordinator router wiring. */
export const coordinatorDependencies: CoordinatorDependencies =
  createCoordinatorDependencies();
