import type { PrismaClient } from "../../generated/prisma/client.js";
import { appendAuditRecord } from "../../infrastructure/audit/audit-writer.js";
import { prisma } from "../../infrastructure/database/prisma.js";
import { withTenantTransaction } from "../../infrastructure/database/tenant-transaction.js";

/**
 * Composition root for the F-09–F-12 institution module. Every read and
 * write runs inside `runInTenantTransaction` (SET LOCAL role + GUCs), so
 * forced RLS scopes faculties/departments/programmes/sessions to the
 * session's tenant (AGENTS.md §3.1); audit rows commit with the mutation.
 */
export interface InstitutionDependencies {
  prisma: PrismaClient;
  runInTenantTransaction: typeof withTenantTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
}

export function createInstitutionDependencies(
  overrides: Partial<InstitutionDependencies> = {},
): InstitutionDependencies {
  const defaults: InstitutionDependencies = {
    prisma,
    runInTenantTransaction: withTenantTransaction,
    auditWriter: { appendAuditRecord },
  };

  return { ...defaults, ...overrides };
}

/** Process-wide singleton consumed by the institution router/service wiring. */
export const institutionDependencies: InstitutionDependencies =
  createInstitutionDependencies();
