import { PlanStatus } from "@clario/shared-contracts";

import {
  Prisma,
  type plan_billing_interval_enum,
  type plan_status_enum,
} from "../../generated/prisma/client.js";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import type { BillingDependencies } from "./deps.js";
import type {
  CreateSubscriptionPlanCommand,
  CreateSubscriptionPlanResult,
  ListSubscriptionPlansResult,
  UpdateSubscriptionPlanCommand,
  UpdateSubscriptionPlanResult,
} from "./subscription-plan.types.js";
import {
  serializeSubscriptionPlan,
  type SubscriptionPlanRow,
} from "./subscription-plan.serializer.js";

function planNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Subscription plan not found.",
  );
}

/**
 * The audit payload for plan mutations. `price_kobo` is normalised to a JSON
 * number; the create/update boundary caps it at `Number.MAX_SAFE_INTEGER`.
 */
function planSnapshot(
  row: SubscriptionPlanRow,
): Record<string, AuditStateSnapshot> {
  return {
    plan_code: row.plan_code,
    plan_name: row.plan_name,
    description: row.description,
    currency: row.currency,
    price_kobo: Number(row.price_kobo),
    billing_interval: row.billing_interval,
    billing_duration_days: row.billing_duration_days,
    max_user_capacity: row.max_user_capacity,
    status: row.status,
  };
}

/**
 * Collects every diagnostic string a `P2002` may carry. Prisma 7 with a driver
 * adapter leaves `meta.target` unset and nests the database error under
 * `meta.driverAdapterError.cause.originalMessage`, so inspecting `target`
 * alone misses the failing constraint.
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
 * Builds the `400 VALIDATION_ERROR` for a unique-constraint violation raised by
 * `subscription_plans_plan_code_key` (CITEXT, case-insensitive) or
 * `subscription_plans_plan_name_key` (case-sensitive). Plans are addressed by
 * name/code in the admin UI, so a duplicate is a field error rather than a 409.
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

  if (haystack.includes("plan_code")) {
    return new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "A subscription plan with this code already exists.",
      [{ field: "plan_code", message: "plan_code is already in use." }],
    );
  }

  if (haystack.includes("plan_name")) {
    return new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "A subscription plan with this name already exists.",
      [{ field: "plan_name", message: "plan_name is already in use." }],
    );
  }

  return null;
}

export interface SubscriptionPlanServiceDeps {
  dependencies: BillingDependencies;
}

export class SubscriptionPlanService {
  private readonly deps: BillingDependencies;

  constructor(deps: SubscriptionPlanServiceDeps) {
    this.deps = deps.dependencies;
  }

  /**
   * `POST /platform/subscription-plans` (FR-007, AC-F02-01). The plan row and
   * its `PLAN_CREATED` audit entry are written in one platform-scope
   * transaction. `price_kobo` is converted to `BIGINT` exactly, never through a
   * float or naira intermediate.
   */
  async createPlan(
    command: CreateSubscriptionPlanCommand,
  ): Promise<CreateSubscriptionPlanResult> {
    const { body, actor, tenantContext } = command;
    const now = new Date();

    let created: SubscriptionPlanRow;
    try {
      created = await this.deps.runInTenantTransaction(
        tenantContext,
        async (tx) => {
          const plan = await tx.subscription_plans.create({
            data: {
              plan_code: body.plan_code,
              plan_name: body.plan_name,
              description: body.description ?? null,
              price_kobo: BigInt(body.price_kobo),
              billing_interval:
                body.billing_interval as plan_billing_interval_enum,
              billing_duration_days: body.billing_duration_days,
              max_user_capacity: body.max_user_capacity,
              status: body.status as plan_status_enum,
              created_by_actor_id: actor.userId,
              created_at: now,
              updated_at: now,
            },
          });

          await this.deps.auditWriter.appendAuditRecord(tx, {
            actorUserId: actor.userId,
            actorRole: actor.activeRole,
            actorIp: actor.ip,
            institutionId: null,
            actionCode: AUDIT_ACTIONS.PLAN_CREATED,
            targetEntityType: "subscription_plans",
            targetEntityId: plan.id,
            resultingState: planSnapshot(plan),
            outcome: "SUCCESS",
          });

          return plan;
        },
      );
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }

    const counts = await this.subscribedInstitutionCounts([created.id]);
    return serializeSubscriptionPlan(created, counts.get(created.id) ?? 0);
  }

  /**
   * `GET /platform/subscription-plans` (F-02 §D). Returns every plan in all
   * statuses, newest first. The subscribed-institution count is derived from
   * `institutional_subscriptions`; it is not a stored column.
   */
  async listPlans(): Promise<ListSubscriptionPlansResult> {
    const rows = await this.deps.prisma.subscription_plans.findMany({
      orderBy: [{ created_at: "desc" }, { id: "desc" }],
    });

    const counts = await this.subscribedInstitutionCounts(
      rows.map((row) => row.id),
    );

    return rows.map((row) =>
      serializeSubscriptionPlan(row, counts.get(row.id) ?? 0),
    );
  }

  /**
   * `PATCH /platform/subscription-plans/{plan_id}` (FR-008). Updates only the
   * plan catalogue row; active `institutional_subscriptions` keep their
   * snapshotted `contracted_price_kobo`/`contracted_max_users` until renewal.
   * A transition into `ARCHIVED` is audited as `PLAN_ARCHIVED` and is the only
   * retirement path (FR-009).
   */
  async updatePlan(
    command: UpdateSubscriptionPlanCommand,
  ): Promise<UpdateSubscriptionPlanResult> {
    const { planId, body, actor, tenantContext } = command;
    const now = new Date();

    let updated: SubscriptionPlanRow;
    try {
      updated = await this.deps.runInTenantTransaction(
        tenantContext,
        async (tx) => {
          const existing = await tx.subscription_plans.findUnique({
            where: { id: planId },
          });
          if (existing === null) {
            throw planNotFound();
          }

          const data: Prisma.subscription_plansUpdateInput = {
            updated_at: now,
          };
          if (body.plan_code !== undefined) data.plan_code = body.plan_code;
          if (body.plan_name !== undefined) data.plan_name = body.plan_name;
          if (body.description !== undefined) {
            data.description = body.description;
          }
          if (body.price_kobo !== undefined) {
            data.price_kobo = BigInt(body.price_kobo);
          }
          if (body.billing_interval !== undefined) {
            data.billing_interval =
              body.billing_interval as plan_billing_interval_enum;
          }
          if (body.billing_duration_days !== undefined) {
            data.billing_duration_days = body.billing_duration_days;
          }
          if (body.max_user_capacity !== undefined) {
            data.max_user_capacity = body.max_user_capacity;
          }
          if (body.status !== undefined) {
            data.status = body.status as plan_status_enum;
          }

          const result = await tx.subscription_plans.update({
            where: { id: planId },
            data,
          });

          const archived =
            body.status === PlanStatus.ARCHIVED &&
            existing.status !== PlanStatus.ARCHIVED;

          await this.deps.auditWriter.appendAuditRecord(tx, {
            actorUserId: actor.userId,
            actorRole: actor.activeRole,
            actorIp: actor.ip,
            institutionId: null,
            actionCode: archived
              ? AUDIT_ACTIONS.PLAN_ARCHIVED
              : AUDIT_ACTIONS.PLAN_UPDATED,
            targetEntityType: "subscription_plans",
            targetEntityId: planId,
            previousState: planSnapshot(existing),
            resultingState: planSnapshot(result),
            outcome: "SUCCESS",
          });

          return result;
        },
      );
    } catch (error) {
      const fieldError = uniqueViolationToFieldError(error);
      if (fieldError !== null) {
        throw fieldError;
      }
      throw error;
    }

    const counts = await this.subscribedInstitutionCounts([planId]);
    return serializeSubscriptionPlan(updated, counts.get(planId) ?? 0);
  }

  /**
   * Counts linked institutional subscriptions per plan without bypassing RLS.
   * The current schema has no platform-admin read policy on
   * `institutional_subscriptions`, so a platform-scope transaction would see
   * zero rows; a superuser read would violate AGENTS.md §3.1. Instead, each
   * institution is visited under its own `clario_app_role` scope and the
   * per-plan group counts are summed. `institution_id` is UNIQUE, so each
   * scope contributes at most one row per plan.
   */
  private async subscribedInstitutionCounts(
    planIds: readonly string[],
  ): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    const uniquePlanIds = [...new Set(planIds)];
    if (uniquePlanIds.length === 0) {
      return counts;
    }

    const institutions = await this.deps.prisma.institutions.findMany({
      select: { id: true },
    });

    for (const institution of institutions) {
      const groups = await this.deps.runInInstitutionScopeTransaction(
        institution.id,
        (tx) =>
          tx.institutional_subscriptions.groupBy({
            by: ["plan_id"],
            where: { plan_id: { in: uniquePlanIds } },
            _count: { _all: true },
          }),
      );

      for (const group of groups) {
        counts.set(
          group.plan_id,
          (counts.get(group.plan_id) ?? 0) + group._count._all,
        );
      }
    }

    return counts;
  }
}
