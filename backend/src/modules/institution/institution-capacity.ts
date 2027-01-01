import { UserAccountStatus } from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * Institution user-capacity gate (FR-039), extracted in Slice 4 Step 0
 * before F-19 cohort registration becomes its third caller (F-13
 * single-create and bulk import were the first two inline copies).
 *
 * Semantics are exactly the approved Slice 3 defaults, unchanged by the
 * extraction: capacity counts ACTIVE + INVITED users against the
 * subscription's `contracted_max_users`, never above the 5,000 ceiling; an
 * institution with no subscription row is bound by the ceiling alone; the
 * gate binds regardless of subscription status. Callers read capacity
 * inside their tenant transaction after taking
 * {@link acquireInstitutionLifecycleLock}, so concurrent creates cannot
 * overshoot the count, and they keep their own error shape (single-create
 * field error, bulk per-row report) from the same numbers.
 */

/** MVP ceiling of users per institution (FR-039, SCA-02). */
export const INSTITUTION_USER_CEILING = 5000;

export interface InstitutionUserCapacity {
  /** Users currently counted against the gate (ACTIVE + INVITED). */
  countedUsers: number;
  /** Effective limit: contracted maximum capped at the 5,000 ceiling. */
  limit: number;
}

/**
 * Transaction-scoped advisory lock serializing one institution's user
 * lifecycle mutations, so the capacity count (FR-039), the last-active-IA
 * check and role auto-grants cannot race a concurrent create, deactivate,
 * role replacement, appointment or cohort registration. The lock key is
 * the original F-13 key — every caller must share it or the serialization
 * silently splits.
 */
export async function acquireInstitutionLifecycleLock(
  tx: Tx,
  institutionId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`clario:institution-users:${institutionId}`}))`;
}

/**
 * Reads the current capacity position for one institution. Must be called
 * inside the tenant transaction (RLS scopes the subscription row; `users`
 * is filtered by institution explicitly) and, for write paths, under
 * {@link acquireInstitutionLifecycleLock}.
 */
export async function readInstitutionUserCapacity(
  tx: Tx,
  institutionId: string,
): Promise<InstitutionUserCapacity> {
  const subscription = await tx.institutional_subscriptions.findUnique({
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
  return { countedUsers, limit };
}

/** True when creating `additionalUsers` more users would exceed the gate. */
export function institutionCapacityExceeded(
  capacity: InstitutionUserCapacity,
  additionalUsers: number,
): boolean {
  return capacity.countedUsers + additionalUsers > capacity.limit;
}
