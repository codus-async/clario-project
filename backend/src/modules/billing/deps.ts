import type { PrismaClient } from "../../generated/prisma/client.js";
import { appendAuditRecord } from "../../infrastructure/audit/audit-writer.js";
import { prisma } from "../../infrastructure/database/prisma.js";
import {
  withInstitutionScopeTransaction,
  withTenantTransaction,
} from "../../infrastructure/database/tenant-transaction.js";

/**
 * Composition root for the F-02 billing module. Writes to the platform-level
 * `subscription_plans` table and the append-only `audit_logs` table run inside
 * `runInTenantTransaction` (SET LOCAL role + GUCs). The RLS-protected
 * `institutional_subscriptions` count is read per institution through
 * `runInInstitutionScopeTransaction`; the service never bypasses RLS with a
 * superuser connection (AGENTS.md §3.1).
 */
export interface BillingDependencies {
  prisma: PrismaClient;
  runInTenantTransaction: typeof withTenantTransaction;
  runInInstitutionScopeTransaction: typeof withInstitutionScopeTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
}

export function createBillingDependencies(
  overrides: Partial<BillingDependencies> = {},
): BillingDependencies {
  const defaults: BillingDependencies = {
    prisma,
    runInTenantTransaction: withTenantTransaction,
    runInInstitutionScopeTransaction: withInstitutionScopeTransaction,
    auditWriter: { appendAuditRecord },
  };

  return { ...defaults, ...overrides };
}

/** Process-wide singleton consumed by the billing router/service wiring. */
export const billingDependencies: BillingDependencies =
  createBillingDependencies();
