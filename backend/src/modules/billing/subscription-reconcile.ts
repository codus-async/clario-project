import { SubscriptionStatus } from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  appendAuditRecord,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import { SUBSCRIPTION_STATUS_CHANGED_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import type { SubscriptionRow } from "./subscription.serializer.js";
import {
  DEFAULT_GRACE_PERIOD_DAYS,
  effectiveSubscriptionState,
} from "./subscription-state.js";

/**
 * Persistence side of the F-04 time-driven lifecycle (FR-016): reconciles a
 * stored subscription row with its effective state at `now`, inside the
 * caller's institution-scoped transaction. A transition is written back
 * with a SYSTEM audit entry (BR-28) and a billing-email outbox event
 * (F-71) atomically — the same transaction, so the notification can never
 * describe a transition that rolled back.
 *
 * Called lazily from every read path that surfaces subscription state
 * (platform list, institution billing, F-01 directory, login/session
 * resolution for the PEP gate) and from the worker expiry sweep, so state
 * is correct whether or not the sweep has run.
 */

export interface GraceSettingsRow {
  id: number;
  default_grace_period_days: number;
  grace_period_permissions_jsonb: unknown;
  expired_permissions_jsonb: unknown;
  updated_by_actor_id: string | null;
  updated_at: Date;
}

/**
 * Reads the singleton grace settings row, creating it with schema defaults
 * (14 days, OD-06 matrix) when a database predates the seed insert.
 */
export async function getGraceSettings(
  tx: Prisma.TransactionClient,
): Promise<GraceSettingsRow> {
  const existing = await tx.platform_subscription_settings.findUnique({
    where: { id: 1 },
  });
  if (existing !== null) {
    return existing;
  }
  return tx.platform_subscription_settings.create({
    data: { id: 1, default_grace_period_days: DEFAULT_GRACE_PERIOD_DAYS },
  });
}

export function subscriptionSnapshot(
  row: SubscriptionRow,
): Record<string, AuditStateSnapshot> {
  return {
    institution_id: row.institution_id,
    plan_id: row.plan_id,
    contracted_price_kobo: Number(row.contracted_price_kobo),
    contracted_max_users: row.contracted_max_users,
    subscription_status: row.subscription_status,
    current_period_start_utc: row.current_period_start?.toISOString() ?? null,
    current_period_end_utc: row.current_period_end?.toISOString() ?? null,
    grace_period_end_utc: row.grace_period_end?.toISOString() ?? null,
    override_grace_period_days: row.override_grace_period_days,
    billing_legal_name: row.billing_legal_name,
    billing_email: row.billing_email,
  };
}

export interface SubscriptionNotificationContext {
  institutionName: string;
  planName: string;
}

/** Enqueues the F-71 billing-email notification for a status change. */
export async function enqueueSubscriptionStatusChanged(
  tx: Prisma.TransactionClient,
  row: SubscriptionRow,
  previousStatus: SubscriptionStatus | null,
  context: SubscriptionNotificationContext,
): Promise<void> {
  await tx.transactional_outbox_events.create({
    data: {
      institution_id: row.institution_id,
      event_type: SUBSCRIPTION_STATUS_CHANGED_EVENT,
      aggregate_type: "institutional_subscription",
      aggregate_id: row.id,
      payload_jsonb: {
        institution_id: row.institution_id,
        institution_name: context.institutionName,
        email: row.billing_email,
        billing_legal_name: row.billing_legal_name,
        previous_status: previousStatus,
        new_status: row.subscription_status,
        plan_name: context.planName,
        current_period_end_utc:
          row.current_period_end?.toISOString() ?? null,
        grace_period_end_utc: row.grace_period_end?.toISOString() ?? null,
      },
    },
  });
}

export interface ReconcileResult {
  row: SubscriptionRow;
  transitioned: boolean;
  effectiveGracePeriodDays: number;
}

/**
 * Applies the FR-016 clock to one row. `context` names are only needed when
 * a transition actually fires (for the notification); callers that already
 * loaded them pass them, others may pass empty strings and accept a
 * plainer email — in practice every caller has the institution at hand and
 * resolves the plan name from the catalogue.
 */
export async function reconcileSubscription(
  tx: Prisma.TransactionClient,
  row: SubscriptionRow,
  settings: GraceSettingsRow,
  institutionTimezone: string,
  now: Date,
  context: SubscriptionNotificationContext,
  audit: { appendAuditRecord: typeof appendAuditRecord } = {
    appendAuditRecord,
  },
): Promise<ReconcileResult> {
  const effective = effectiveSubscriptionState(
    {
      status: row.subscription_status as SubscriptionStatus,
      currentPeriodEnd: row.current_period_end,
      gracePeriodEnd: row.grace_period_end,
      overrideGracePeriodDays: row.override_grace_period_days,
    },
    settings.default_grace_period_days,
    institutionTimezone,
    now,
  );

  if (!effective.changed) {
    return {
      row,
      transitioned: false,
      effectiveGracePeriodDays: effective.effectiveGracePeriodDays,
    };
  }

  const previousStatus = row.subscription_status as SubscriptionStatus;
  const updated = await tx.institutional_subscriptions.update({
    where: { id: row.id },
    data: {
      subscription_status: effective.status,
      grace_period_end: effective.gracePeriodEnd,
      updated_at: now,
    },
  });

  await audit.appendAuditRecord(tx, {
    actorUserId: null,
    actorRole: "SYSTEM",
    actorIp: null,
    institutionId: row.institution_id,
    actionCode: AUDIT_ACTIONS.SUBSCRIPTION_STATUS_CHANGED,
    targetEntityType: "institutional_subscriptions",
    targetEntityId: row.id,
    previousState: subscriptionSnapshot(row),
    resultingState: subscriptionSnapshot(updated),
    justificationReason:
      "Time-driven transition (FR-016): subscription period/grace elapsed.",
    outcome: "SUCCESS",
  });

  if (effective.status !== previousStatus) {
    await enqueueSubscriptionStatusChanged(
      tx,
      updated,
      previousStatus,
      context,
    );
  }

  return {
    row: updated,
    transitioned: effective.status !== previousStatus,
    effectiveGracePeriodDays: effective.effectiveGracePeriodDays,
  };
}
