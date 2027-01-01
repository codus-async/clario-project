import { PlanStatus, RoleCode, SubscriptionStatus } from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import type { BillingDependencies } from "./deps.js";
import {
  enqueueSubscriptionStatusChanged,
  getGraceSettings,
  reconcileSubscription,
  subscriptionSnapshot,
  type GraceSettingsRow,
} from "./subscription-reconcile.js";
import {
  serializeGracePeriodSettings,
  serializePaymentTransaction,
  serializeSubscription,
  type SubscriptionPlanSummaryRow,
  type SubscriptionRow,
  type SubscriptionWire,
} from "./subscription.serializer.js";
import { isManualTransitionAllowed } from "./subscription-state.js";
import type {
  AssignSubscriptionCommand,
  ChangeSubscriptionStatusCommand,
  GetGracePeriodSettingsResult,
  GetInstitutionBillingCommand,
  GetInstitutionBillingResult,
  GraceOverrideCommand,
  ListSubscriptionsCommand,
  ListSubscriptionsResult,
  SelectPlanCommand,
  UpdateBillingProfileCommand,
  UpdateGracePeriodSettingsCommand,
} from "./subscription.types.js";

/**
 * F-03/F-04 institutional subscription + grace-period management
 * (FR-010–FR-017).
 *
 * RLS note (AGENTS.md §3.1): `institutional_subscriptions` is a forced-RLS
 * tenant table with no platform-admin read policy, so every subscription
 * read/write runs inside that institution's scope transaction. Platform
 * cross-tenant surfaces (list, locate-by-subscription-id, expiry sweep)
 * iterate institutions and visit each scope — the same pattern F-02 uses
 * for subscribed-institution counts — never a superuser bypass.
 *
 * Payments (F-67–F-69) are out of scope: plan selection parks the
 * subscription in `PENDING_PAYMENT`, and activation/renewal is a manual
 * platform-admin transition recording an offline payment until the
 * gateway lands.
 */

interface InstitutionSummary {
  id: string;
  name: string;
  code_slug: string;
  timezone_iana: string;
}

function notFound(what: string): AppError {
  return new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, `${what} not found.`);
}

function fieldError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

export interface SubscriptionServiceDeps {
  dependencies: BillingDependencies;
  /** Injectable clock for tests; defaults to the wall clock. */
  now?: () => Date;
}

export class SubscriptionService {
  private readonly deps: BillingDependencies;
  private readonly now: () => Date;

  constructor(deps: SubscriptionServiceDeps) {
    this.deps = deps.dependencies;
    this.now = deps.now ?? (() => new Date());
  }

  // -------------------------------------------------------------------------
  // Platform surfaces (Module A)
  // -------------------------------------------------------------------------

  /** `GET /platform/subscriptions` (FR-010), renewal date ascending. */
  async listSubscriptions(
    command: ListSubscriptionsCommand,
  ): Promise<ListSubscriptionsResult> {
    const { query } = command;
    const now = this.now();
    const institutions = await this.listInstitutions();
    const plans = await this.planMap();
    const settings = await this.readSettings();
    const items: SubscriptionWire[] = [];

    for (const institution of institutions) {
      const wire = await this.deps.runInInstitutionScopeTransaction(
        institution.id,
        async (tx) => {
          const row = await tx.institutional_subscriptions.findUnique({
            where: { institution_id: institution.id },
          });
          if (row === null) {
            return null;
          }
          const plan = plans.get(row.plan_id);
          if (plan === undefined) {
            return null;
          }
          const reconciled = await reconcileSubscription(
            tx,
            row,
            settings,
            institution.timezone_iana,
            now,
            { institutionName: institution.name, planName: plan.plan_name },
            this.deps.auditWriter,
          );
          return this.toWire(
            reconciled.row,
            plan,
            institution,
            await this.activeUserCount(institution.id),
            reconciled.effectiveGracePeriodDays,
            now,
          );
        },
      );
      if (wire !== null && this.matchesFilters(wire, query)) {
        items.push(wire);
      }
    }

    items.sort((a, b) => {
      const aEnd = a.current_period_end_utc;
      const bEnd = b.current_period_end_utc;
      if (aEnd === null && bEnd === null) return 0;
      if (aEnd === null) return 1;
      if (bEnd === null) return -1;
      return aEnd.localeCompare(bEnd);
    });
    return items;
  }

  /**
   * `POST /platform/institutions/{id}/subscription` — assign/change plan,
   * snapshotting contracted price/capacity (FR-008 preservation starts
   * here). `activate` records a manual/offline payment.
   */
  async assignSubscription(
    command: AssignSubscriptionCommand,
  ): Promise<SubscriptionWire> {
    const { institutionId, body, actor } = command;
    const now = this.now();
    const institution = await this.requireInstitution(institutionId);
    const plan = await this.requireSelectablePlan(body.plan_id);
    await this.assertCapacity(institutionId, plan.max_user_capacity);
    const settings = await this.readSettings();

    const period = body.activate
      ? this.resolvePeriod(body, plan.billing_duration_days, now)
      : { start: null, end: null };
    const targetStatus = body.activate
      ? SubscriptionStatus.ACTIVE
      : SubscriptionStatus.PENDING_PAYMENT;

    const row = await this.deps.runInInstitutionScopeTransaction(
      institutionId,
      async (tx) => {
        const existing = await tx.institutional_subscriptions.findUnique({
          where: { institution_id: institutionId },
        });
        const previousStatus =
          existing === null
            ? null
            : ((await reconcileSubscription(
                tx,
                existing,
                settings,
                institution.timezone_iana,
                now,
                {
                  institutionName: institution.name,
                  planName: plan.plan_name,
                },
                this.deps.auditWriter,
              )).row.subscription_status as SubscriptionStatus);

        const data = {
          plan_id: plan.id,
          contracted_price_kobo: plan.price_kobo,
          contracted_max_users: plan.max_user_capacity,
          subscription_status: targetStatus,
          current_period_start: period.start,
          current_period_end: period.end,
          grace_period_end: null,
          billing_legal_name: body.billing_legal_name,
          billing_email: body.billing_email,
          billing_address: body.billing_address ?? null,
          tax_rc_number: body.tax_rc_number ?? null,
          billing_contact_phone: body.billing_contact_phone ?? null,
          updated_at: now,
        };
        const saved =
          existing === null
            ? await tx.institutional_subscriptions.create({
                data: { institution_id: institutionId, ...data },
              })
            : await tx.institutional_subscriptions.update({
                where: { id: existing.id },
                data,
              });

        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId,
          actionCode: AUDIT_ACTIONS.SUBSCRIPTION_ASSIGNED,
          targetEntityType: "institutional_subscriptions",
          targetEntityId: saved.id,
          previousState:
            existing === null ? null : subscriptionSnapshot(existing),
          resultingState: subscriptionSnapshot(saved),
          justificationReason: body.reason ?? null,
          outcome: "SUCCESS",
        });
        if (previousStatus !== targetStatus) {
          await enqueueSubscriptionStatusChanged(
            tx,
            saved,
            previousStatus,
            { institutionName: institution.name, planName: plan.plan_name },
          );
        }
        return saved;
      },
    );

    return this.toWire(
      row,
      plan,
      institution,
      await this.activeUserCount(institutionId),
      row.override_grace_period_days ?? settings.default_grace_period_days,
      now,
    );
  }

  /** `POST /platform/subscriptions/{id}/status` — manual transition. */
  async changeSubscriptionStatus(
    command: ChangeSubscriptionStatusCommand,
  ): Promise<SubscriptionWire> {
    const { subscriptionId, body, actor } = command;
    const now = this.now();
    const located = await this.locateSubscription(subscriptionId);
    const settings = await this.readSettings();
    const plans = await this.planMap();

    const row = await this.deps.runInInstitutionScopeTransaction(
      located.institution.id,
      async (tx) => {
        const existing = await tx.institutional_subscriptions.findUnique({
          where: { id: subscriptionId },
        });
        if (existing === null) {
          throw notFound("Subscription");
        }
        const plan = plans.get(existing.plan_id);
        if (plan === undefined) {
          throw notFound("Subscription plan");
        }
        const reconciled = await reconcileSubscription(
          tx,
          existing,
          settings,
          located.institution.timezone_iana,
          now,
          {
            institutionName: located.institution.name,
            planName: plan.plan_name,
          },
          this.deps.auditWriter,
        );
        const from = reconciled.row
          .subscription_status as SubscriptionStatus;
        const to = body.target_status as SubscriptionStatus;
        if (!isManualTransitionAllowed(from, to)) {
          throw fieldError(
            "target_status",
            `Cannot transition subscription from ${from} to ${to}.`,
          );
        }

        const period =
          to === SubscriptionStatus.ACTIVE
            ? this.resolvePeriod(body, plan.billing_duration_days, now)
            : {
                start: reconciled.row.current_period_start,
                end: reconciled.row.current_period_end,
              };
        const saved = await tx.institutional_subscriptions.update({
          where: { id: subscriptionId },
          data: {
            subscription_status: to,
            current_period_start: period.start,
            current_period_end: period.end,
            grace_period_end:
              to === SubscriptionStatus.ACTIVE
                ? null
                : reconciled.row.grace_period_end,
            // Renewal re-snapshots contracted terms from the current plan
            // catalogue (FR-008: preserved until the next renewal cycle).
            ...(to === SubscriptionStatus.ACTIVE
              ? {
                  contracted_price_kobo: plan.price_kobo,
                  contracted_max_users: plan.max_user_capacity,
                }
              : {}),
            updated_at: now,
          },
        });

        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId: located.institution.id,
          actionCode: AUDIT_ACTIONS.SUBSCRIPTION_STATUS_CHANGED,
          targetEntityType: "institutional_subscriptions",
          targetEntityId: saved.id,
          previousState: subscriptionSnapshot(reconciled.row),
          resultingState: subscriptionSnapshot(saved),
          justificationReason: body.reason ?? null,
          outcome: "SUCCESS",
        });
        if (from !== to) {
          await enqueueSubscriptionStatusChanged(tx, saved, from, {
            institutionName: located.institution.name,
            planName: plan.plan_name,
          });
        }
        return saved;
      },
    );

    const plan = plans.get(row.plan_id) as SubscriptionPlanSummaryRow;
    return this.toWire(
      row,
      plan,
      located.institution,
      await this.activeUserCount(located.institution.id),
      row.override_grace_period_days ?? settings.default_grace_period_days,
      now,
    );
  }

  /** `GET /platform/settings/grace-period` (FR-015). */
  async getGracePeriodSettings(): Promise<GetGracePeriodSettingsResult> {
    const settings = await this.deps.runInTenantTransaction(
      {
        institutionId: null,
        isPlatformAdmin: true,
        activeRole: RoleCode.PLATFORM_ADMIN,
        coordinatorAppointmentId: null,
      },
      (tx) => getGraceSettings(tx),
    );
    return serializeGracePeriodSettings(settings);
  }

  /**
   * `PUT /platform/settings/grace-period` (FR-015, FR-017). Updating the
   * default recalculates grace ends for currently-affected subscriptions
   * (F-04 §D) via reconciliation under the new settings.
   */
  async updateGracePeriodSettings(
    command: UpdateGracePeriodSettingsCommand,
  ): Promise<GetGracePeriodSettingsResult> {
    const { body, actor, tenantContext } = command;
    const now = this.now();

    const settings = await this.deps.runInTenantTransaction(
      tenantContext,
      async (tx) => {
        const existing = await getGraceSettings(tx);
        const gracePermissions = {
          ...asBooleanRecord(existing.grace_period_permissions_jsonb),
          ...definedOnly(body.grace_period_permissions),
        };
        const expiredPermissions = {
          ...asBooleanRecord(existing.expired_permissions_jsonb),
          ...definedOnly(body.expired_permissions),
        };
        const saved = await tx.platform_subscription_settings.update({
          where: { id: 1 },
          data: {
            default_grace_period_days: body.default_grace_period_days,
            grace_period_permissions_jsonb: gracePermissions,
            expired_permissions_jsonb: expiredPermissions,
            updated_by_actor_id: actor.userId,
            updated_at: now,
          },
        });
        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId: null,
          actionCode: AUDIT_ACTIONS.GRACE_PERIOD_SETTINGS_UPDATED,
          targetEntityType: "platform_subscription_settings",
          // Singleton row (id=1); audit target ids are UUIDs, and
          // z.uuid() rejects the nil-variant form, so use the
          // 4000-8000 sentinel shape used elsewhere in the codebase.
          targetEntityId: "00000000-0000-4000-8000-000000000001",
          previousState: {
            default_grace_period_days: existing.default_grace_period_days,
          },
          resultingState: {
            default_grace_period_days: saved.default_grace_period_days,
            grace_period_permissions: gracePermissions,
            expired_permissions: expiredPermissions,
          },
          outcome: "SUCCESS",
        });
        return saved;
      },
    );

    // Recalculate affected subscriptions under the new default (F-04 §D).
    await this.sweepExpiredSubscriptions(settings);
    return serializeGracePeriodSettings(settings);
  }

  /** `PUT /platform/subscriptions/{id}/grace-override` (FR-015). */
  async setGraceOverride(command: GraceOverrideCommand): Promise<SubscriptionWire> {
    const { subscriptionId, body, actor } = command;
    const now = this.now();
    const located = await this.locateSubscription(subscriptionId);
    const settings = await this.readSettings();
    const plans = await this.planMap();

    const row = await this.deps.runInInstitutionScopeTransaction(
      located.institution.id,
      async (tx) => {
        const existing = await tx.institutional_subscriptions.findUnique({
          where: { id: subscriptionId },
        });
        if (existing === null) {
          throw notFound("Subscription");
        }
        const plan = plans.get(existing.plan_id);
        if (plan === undefined) {
          throw notFound("Subscription plan");
        }
        const saved = await tx.institutional_subscriptions.update({
          where: { id: subscriptionId },
          data: {
            override_grace_period_days: body.override_grace_period_days,
            override_justification: body.justification,
            updated_at: now,
          },
        });
        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId: located.institution.id,
          actionCode: AUDIT_ACTIONS.GRACE_PERIOD_OVERRIDE_UPDATED,
          targetEntityType: "institutional_subscriptions",
          targetEntityId: saved.id,
          previousState: subscriptionSnapshot(existing),
          resultingState: subscriptionSnapshot(saved),
          justificationReason: body.justification,
          outcome: "SUCCESS",
        });
        // Recalculate grace end / possible transition under the override.
        const reconciled = await reconcileSubscription(
          tx,
          saved,
          settings,
          located.institution.timezone_iana,
          now,
          {
            institutionName: located.institution.name,
            planName: plan.plan_name,
          },
          this.deps.auditWriter,
        );
        return reconciled.row;
      },
    );

    const plan = plans.get(row.plan_id) as SubscriptionPlanSummaryRow;
    return this.toWire(
      row,
      plan,
      located.institution,
      await this.activeUserCount(located.institution.id),
      row.override_grace_period_days ?? settings.default_grace_period_days,
      now,
    );
  }

  // -------------------------------------------------------------------------
  // Billing profile (FR-012, both actors)
  // -------------------------------------------------------------------------

  async updateBillingProfile(
    command: UpdateBillingProfileCommand,
  ): Promise<SubscriptionWire> {
    const { body, actor } = command;
    const now = this.now();
    const institution =
      command.institutionId !== undefined
        ? await this.requireInstitution(command.institutionId)
        : (await this.locateSubscription(command.subscriptionId as string))
            .institution;
    const settings = await this.readSettings();
    const plans = await this.planMap();

    const row = await this.deps.runInInstitutionScopeTransaction(
      institution.id,
      async (tx) => {
        const existing = await tx.institutional_subscriptions.findUnique({
          where: { institution_id: institution.id },
        });
        if (existing === null) {
          throw notFound("Subscription");
        }
        const plan = plans.get(existing.plan_id);
        if (plan === undefined) {
          throw notFound("Subscription plan");
        }
        const reconciled = await reconcileSubscription(
          tx,
          existing,
          settings,
          institution.timezone_iana,
          now,
          { institutionName: institution.name, planName: plan.plan_name },
          this.deps.auditWriter,
        );
        const saved = await tx.institutional_subscriptions.update({
          where: { id: existing.id },
          data: {
            billing_legal_name: body.billing_legal_name,
            billing_email: body.billing_email,
            billing_address: body.billing_address ?? null,
            tax_rc_number: body.tax_rc_number ?? null,
            billing_contact_phone: body.billing_contact_phone ?? null,
            updated_at: now,
          },
        });
        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId: institution.id,
          actionCode: AUDIT_ACTIONS.SUBSCRIPTION_BILLING_PROFILE_UPDATED,
          targetEntityType: "institutional_subscriptions",
          targetEntityId: saved.id,
          previousState: subscriptionSnapshot(reconciled.row),
          resultingState: subscriptionSnapshot(saved),
          outcome: "SUCCESS",
        });
        return saved;
      },
    );

    const plan = plans.get(row.plan_id) as SubscriptionPlanSummaryRow;
    return this.toWire(
      row,
      plan,
      institution,
      await this.activeUserCount(institution.id),
      row.override_grace_period_days ?? settings.default_grace_period_days,
      now,
    );
  }

  // -------------------------------------------------------------------------
  // Institution surfaces (Module B, own tenant only)
  // -------------------------------------------------------------------------

  /** `GET /institution/billing/subscription` (FR-011). */
  async getInstitutionBilling(
    command: GetInstitutionBillingCommand,
  ): Promise<GetInstitutionBillingResult> {
    const now = this.now();
    const institution = await this.requireInstitution(command.institutionId);
    const settings = await this.readSettings();
    const plans = await this.planMap();
    const activeUsers = await this.activeUserCount(institution.id);

    return this.deps.runInInstitutionScopeTransaction(
      institution.id,
      async (tx) => {
        const existing = await tx.institutional_subscriptions.findUnique({
          where: { institution_id: institution.id },
        });
        if (existing === null) {
          return { subscription: null, payment_history: [] };
        }
        const plan = plans.get(existing.plan_id);
        if (plan === undefined) {
          throw notFound("Subscription plan");
        }
        const reconciled = await reconcileSubscription(
          tx,
          existing,
          settings,
          institution.timezone_iana,
          now,
          { institutionName: institution.name, planName: plan.plan_name },
          this.deps.auditWriter,
        );
        const payments = await tx.payment_transactions.findMany({
          where: { subscription_id: existing.id },
          orderBy: [{ initiated_at: "desc" }, { id: "desc" }],
          take: 100,
        });
        return {
          subscription: this.toWire(
            reconciled.row,
            plan,
            institution,
            activeUsers,
            reconciled.effectiveGracePeriodDays,
            now,
          ),
          payment_history: payments.map(serializePaymentTransaction),
        };
      },
    );
  }

  /**
   * `POST /institution/billing/subscription/select-plan` (FR-013 without
   * F-67 payment initiation): parks in `PENDING_PAYMENT`. Rejected while
   * `ACTIVE`/`GRACE_PERIOD` so a paying tenant is never silently
   * restricted; renewal selection applies once expired/cancelled/pending.
   */
  async selectPlan(command: SelectPlanCommand): Promise<SubscriptionWire> {
    const { institutionId, body, actor } = command;
    const now = this.now();
    const institution = await this.requireInstitution(institutionId);
    const plan = await this.requireSelectablePlan(body.plan_id);
    await this.assertCapacity(institutionId, plan.max_user_capacity);
    const settings = await this.readSettings();

    const row = await this.deps.runInInstitutionScopeTransaction(
      institutionId,
      async (tx) => {
        const existing = await tx.institutional_subscriptions.findUnique({
          where: { institution_id: institutionId },
        });
        let previousStatus: SubscriptionStatus | null = null;
        if (existing !== null) {
          const reconciled = await reconcileSubscription(
            tx,
            existing,
            settings,
            institution.timezone_iana,
            now,
            { institutionName: institution.name, planName: plan.plan_name },
            this.deps.auditWriter,
          );
          previousStatus = reconciled.row
            .subscription_status as SubscriptionStatus;
          if (
            previousStatus === SubscriptionStatus.ACTIVE ||
            previousStatus === SubscriptionStatus.GRACE_PERIOD
          ) {
            throw fieldError(
              "plan_id",
              "Subscription is currently active; plan changes take effect at renewal.",
            );
          }
        } else if (
          body.billing_legal_name === undefined ||
          body.billing_email === undefined
        ) {
          throw fieldError(
            "billing_legal_name",
            "billing_legal_name and billing_email are required for a first subscription.",
          );
        }

        const data = {
          plan_id: plan.id,
          contracted_price_kobo: plan.price_kobo,
          contracted_max_users: plan.max_user_capacity,
          subscription_status: SubscriptionStatus.PENDING_PAYMENT,
          current_period_start: null,
          current_period_end: null,
          grace_period_end: null,
          billing_legal_name:
            body.billing_legal_name ?? existing?.billing_legal_name ?? "",
          billing_email: body.billing_email ?? existing?.billing_email ?? "",
          billing_address:
            body.billing_address !== undefined
              ? body.billing_address
              : (existing?.billing_address ?? null),
          tax_rc_number:
            body.tax_rc_number !== undefined
              ? body.tax_rc_number
              : (existing?.tax_rc_number ?? null),
          billing_contact_phone:
            body.billing_contact_phone !== undefined
              ? body.billing_contact_phone
              : (existing?.billing_contact_phone ?? null),
          updated_at: now,
        };
        const saved =
          existing === null
            ? await tx.institutional_subscriptions.create({
                data: { institution_id: institutionId, ...data },
              })
            : await tx.institutional_subscriptions.update({
                where: { id: existing.id },
                data,
              });

        await this.deps.auditWriter.appendAuditRecord(tx, {
          actorUserId: actor.userId,
          actorRole: actor.activeRole,
          actorIp: actor.ip,
          institutionId,
          actionCode: AUDIT_ACTIONS.SUBSCRIPTION_PLAN_SELECTED,
          targetEntityType: "institutional_subscriptions",
          targetEntityId: saved.id,
          previousState:
            existing === null ? null : subscriptionSnapshot(existing),
          resultingState: subscriptionSnapshot(saved),
          outcome: "SUCCESS",
        });
        if (previousStatus !== SubscriptionStatus.PENDING_PAYMENT) {
          await enqueueSubscriptionStatusChanged(
            tx,
            saved,
            previousStatus,
            { institutionName: institution.name, planName: plan.plan_name },
          );
        }
        return saved;
      },
    );

    return this.toWire(
      row,
      plan,
      institution,
      await this.activeUserCount(institutionId),
      row.override_grace_period_days ?? settings.default_grace_period_days,
      now,
    );
  }

  // -------------------------------------------------------------------------
  // Worker sweep + shared state lookup
  // -------------------------------------------------------------------------

  /**
   * FR-016 expiry sweep for the worker: reconciles every institution's
   * subscription under current settings. Returns transition count.
   */
  async sweepExpiredSubscriptions(
    knownSettings?: GraceSettingsRow,
  ): Promise<number> {
    const now = this.now();
    const settings = knownSettings ?? (await this.readSettings());
    const institutions = await this.listInstitutions();
    const plans = await this.planMap();
    let transitions = 0;
    for (const institution of institutions) {
      const transitioned = await this.deps.runInInstitutionScopeTransaction(
        institution.id,
        async (tx) => {
          const row = await tx.institutional_subscriptions.findUnique({
            where: { institution_id: institution.id },
          });
          if (row === null) {
            return false;
          }
          const plan = plans.get(row.plan_id);
          const reconciled = await reconcileSubscription(
            tx,
            row,
            settings,
            institution.timezone_iana,
            now,
            {
              institutionName: institution.name,
              planName: plan?.plan_name ?? "Clario subscription",
            },
            this.deps.auditWriter,
          );
          return reconciled.transitioned;
        },
      );
      if (transitioned) {
        transitions += 1;
      }
    }
    return transitions;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private matchesFilters(
    wire: SubscriptionWire,
    query: ListSubscriptionsCommand["query"],
  ): boolean {
    if (query.status !== undefined && wire.subscription_status !== query.status) {
      return false;
    }
    if (query.plan_id !== undefined && wire.plan.id !== query.plan_id) {
      return false;
    }
    if (query.renewal_after !== undefined) {
      if (
        wire.current_period_end_utc === null ||
        wire.current_period_end_utc < new Date(query.renewal_after).toISOString()
      ) {
        return false;
      }
    }
    if (query.renewal_before !== undefined) {
      if (
        wire.current_period_end_utc === null ||
        wire.current_period_end_utc > new Date(query.renewal_before).toISOString()
      ) {
        return false;
      }
    }
    return true;
  }

  private resolvePeriod(
    body: { current_period_start?: string; current_period_end?: string },
    billingDurationDays: number,
    now: Date,
  ): { start: Date; end: Date } {
    const start =
      body.current_period_start !== undefined
        ? new Date(body.current_period_start)
        : now;
    const end =
      body.current_period_end !== undefined
        ? new Date(body.current_period_end)
        : new Date(start.getTime() + billingDurationDays * 24 * 60 * 60 * 1000);
    if (end.getTime() <= start.getTime()) {
      throw fieldError(
        "current_period_end",
        "current_period_end must be after current_period_start.",
      );
    }
    return { start, end };
  }

  private async requireInstitution(
    institutionId: string,
  ): Promise<InstitutionSummary> {
    const institution = await this.deps.prisma.institutions.findUnique({
      where: { id: institutionId },
      select: { id: true, name: true, code_slug: true, timezone_iana: true },
    });
    if (institution === null) {
      throw notFound("Institution");
    }
    return institution;
  }

  private async listInstitutions(): Promise<InstitutionSummary[]> {
    return this.deps.prisma.institutions.findMany({
      select: { id: true, name: true, code_slug: true, timezone_iana: true },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
    });
  }

  private async requireSelectablePlan(
    planId: string,
  ): Promise<SubscriptionPlanSummaryRow> {
    const plan = await this.deps.prisma.subscription_plans.findUnique({
      where: { id: planId },
    });
    if (plan === null) {
      throw notFound("Subscription plan");
    }
    if (plan.status !== PlanStatus.ACTIVE) {
      throw fieldError(
        "plan_id",
        "Selected plan must be ACTIVE; draft/archived plans are not selectable.",
      );
    }
    return plan;
  }

  /** AC-F03-02: plan capacity must cover current active users. */
  private async assertCapacity(
    institutionId: string,
    maxUserCapacity: number,
  ): Promise<void> {
    const activeUsers = await this.activeUserCount(institutionId);
    if (maxUserCapacity < activeUsers) {
      throw fieldError(
        "plan_id",
        `Plan capacity ${String(maxUserCapacity)} is below the institution's ${String(activeUsers)} active users.`,
      );
    }
  }

  private async activeUserCount(institutionId: string): Promise<number> {
    return this.deps.prisma.users.count({
      where: { institution_id: institutionId, account_status: "ACTIVE" },
    });
  }

  private async planMap(): Promise<Map<string, SubscriptionPlanSummaryRow>> {
    const plans = await this.deps.prisma.subscription_plans.findMany();
    return new Map(plans.map((plan) => [plan.id, plan]));
  }

  private async readSettings(): Promise<GraceSettingsRow> {
    // Settings are platform-level (no RLS); read on the plain client, but
    // create-if-missing inside a transaction so concurrent first reads
    // cannot double-insert the singleton.
    const existing =
      await this.deps.prisma.platform_subscription_settings.findUnique({
        where: { id: 1 },
      });
    if (existing !== null) {
      return existing;
    }
    return this.deps.runInTenantTransaction(
      {
        institutionId: null,
        isPlatformAdmin: true,
        activeRole: RoleCode.PLATFORM_ADMIN,
        coordinatorAppointmentId: null,
      },
      (tx) => getGraceSettings(tx),
    );
  }

  /**
   * Locates a subscription's institution by visiting each tenant scope
   * (RLS leaves no cross-tenant index read). Bounded by institution count;
   * a platform read policy is a schema change for a later slice.
   */
  private async locateSubscription(subscriptionId: string): Promise<{
    institution: InstitutionSummary;
  }> {
    const institutions = await this.listInstitutions();
    for (const institution of institutions) {
      const found = await this.deps.runInInstitutionScopeTransaction(
        institution.id,
        (tx) =>
          tx.institutional_subscriptions.findUnique({
            where: { id: subscriptionId },
            select: { id: true },
          }),
      );
      if (found !== null) {
        return { institution };
      }
    }
    throw notFound("Subscription");
  }

  private toWire(
    row: SubscriptionRow,
    plan: SubscriptionPlanSummaryRow,
    institution: InstitutionSummary,
    currentActiveUsers: number,
    effectiveGracePeriodDays: number,
    now: Date,
  ): SubscriptionWire {
    return serializeSubscription({
      subscription: row,
      plan,
      institutionName: institution.name,
      institutionCodeSlug: institution.code_slug,
      currentActiveUsers,
      effectiveGracePeriodDays,
      now,
    });
  }
}

function asBooleanRecord(value: unknown): Record<string, boolean> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  const result: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === "boolean") {
      result[key] = entry;
    }
  }
  return result;
}

function definedOnly(
  value: Record<string, boolean | undefined> | undefined,
): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (value === undefined) {
    return result;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) {
      result[key] = entry;
    }
  }
  return result;
}

