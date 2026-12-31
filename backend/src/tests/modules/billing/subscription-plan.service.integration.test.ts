import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { PlanBillingInterval, PlanStatus, RoleCode } from "@clario/shared-contracts";
import { Client } from "pg";
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppError } from "../../../errors/app-error.js";
import { ERROR_CODES } from "../../../errors/error-codes.js";
import { PrismaClient } from "../../../generated/prisma/client.js";
import { appendAuditRecord } from "../../../infrastructure/audit/audit-writer.js";
import {
  withInstitutionScopeTransaction,
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { SubscriptionPlanService } from "../../../modules/billing/subscription-plan.service.js";
import type {
  CreateSubscriptionPlanBody,
  UpdateSubscriptionPlanBody,
} from "../../../modules/billing/schemas/subscription-plan.schemas.js";
import type { BillingActor } from "../../../modules/billing/subscription-plan.types.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "Clario_Dev_DB_2026_StrongPassword";
const POSTGRES_DB = "clario";

const platformAdminContext: TenantContext = {
  institutionId: null,
  isPlatformAdmin: true,
  activeRole: RoleCode.PLATFORM_ADMIN,
  coordinatorAppointmentId: null,
};

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: SubscriptionPlanService;
let actorUserId: string;
let actor: BillingActor;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

/**
 * Builds an already-validated create body. The schema tests cover the parsing
 * path; this keeps the integration test focused on transactional behaviour.
 */
function createBody(
  unique: string,
  overrides: Partial<CreateSubscriptionPlanBody> = {},
): CreateSubscriptionPlanBody {
  return {
    plan_code: `PLAN-${unique}`,
    plan_name: `Plan ${unique}`,
    description: null,
    price_kobo: 250_000_000,
    billing_interval: PlanBillingInterval.ANNUAL,
    billing_duration_days: 365,
    max_user_capacity: 5000,
    status: PlanStatus.DRAFT,
    ...overrides,
  };
}

async function seedInstitution(code: string): Promise<string> {
  const result = await sql.query<{ id: string }>(
    `INSERT INTO institutions (
       name, code_slug, primary_contact_name, primary_contact_email, account_status
     ) VALUES ($1, $2, 'Billing Test Contact', $3, 'ACTIVE')
     RETURNING id`,
    [
      `Billing Test University ${code}`,
      code.slice(0, 20),
      `billing-${code.toLowerCase()}@example.edu`,
    ],
  );
  return firstRow(result.rows).id;
}

async function seedSubscription(
  institutionId: string,
  planId: string,
  contractedPriceKobo: bigint,
  contractedMaxUsers: number,
): Promise<void> {
  await sql.query(
    `INSERT INTO institutional_subscriptions (
       institution_id, plan_id, contracted_price_kobo, contracted_max_users,
       billing_legal_name, billing_email
     ) VALUES ($1, $2, $3::bigint, $4, 'Billing Test University', 'billing@example.edu')`,
    [
      institutionId,
      planId,
      contractedPriceKobo.toString(),
      contractedMaxUsers,
    ],
  );
}

beforeAll(async () => {
  container = await new GenericContainer("postgres:16")
    .withEnvironment({ POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB })
    .withExposedPorts(5432)
    .withWaitStrategy(
      Wait.forLogMessage(/database system is ready to accept connections/, 2),
    )
    .start();

  const connectionString = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${container.getHost()}:${String(
    container.getMappedPort(5432),
  )}/${POSTGRES_DB}`;

  sql = new Client({ connectionString });
  await sql.connect();

  const migrations = (await readdir(MIGRATIONS_DIR, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  expect(migrations.length).toBeGreaterThanOrEqual(8);
  for (const migration of migrations) {
    const statement = await readFile(
      join(MIGRATIONS_DIR, migration, "migration.sql"),
      "utf8",
    );
    await sql.query(statement);
  }

  const actorRows = await sql.query<{ id: string }>(
    `INSERT INTO users (is_platform_admin, mfa_required, full_name, email, account_status)
     VALUES (TRUE, TRUE, 'Billing Platform Actor', 'billing-actor@clario.test', 'ACTIVE')
     RETURNING id`,
  );
  actorUserId = firstRow(actorRows.rows).id;
  actor = {
    userId: actorUserId,
    activeRole: RoleCode.PLATFORM_ADMIN,
    ip: "203.0.113.7",
  };

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });

  const runInTenantTransaction: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) => withTenantTransaction(context, handler, { client: db, ...options });

  const runInInstitutionScopeTransaction: typeof withInstitutionScopeTransaction =
    (institutionId, handler, options) =>
      withInstitutionScopeTransaction(institutionId, handler, {
        client: db,
        ...options,
      });

  service = new SubscriptionPlanService({
    dependencies: {
      prisma: db,
      runInTenantTransaction,
      runInInstitutionScopeTransaction,
      auditWriter: { appendAuditRecord },
    },
  });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("SubscriptionPlanService.createPlan (FR-007, AC-F02-01)", () => {
  it("stores integer kobo, the actor and a PLAN_CREATED audit entry atomically", async () => {
    const body = createBody("CREATE1", { status: PlanStatus.ACTIVE });
    const result = await service.createPlan({
      body,
      actor,
      tenantContext: platformAdminContext,
    });

    expect(result).toMatchObject({
      plan_code: "PLAN-CREATE1",
      plan_name: "Plan CREATE1",
      currency: "NGN",
      price_kobo: 250_000_000,
      billing_interval: PlanBillingInterval.ANNUAL,
      billing_duration_days: 365,
      max_user_capacity: 5000,
      status: PlanStatus.ACTIVE,
      subscribed_institutions_count: 0,
    });
    expect(result.created_at_utc).toMatch(/Z$/);

    const plan = firstRow(
      (
        await sql.query<{
          plan_code: string;
          price_kobo: string;
          created_by_actor_id: string;
          status: string;
        }>(
          `SELECT plan_code, price_kobo, created_by_actor_id, status
           FROM subscription_plans WHERE id = $1`,
          [result.id],
        )
      ).rows,
    );
    expect(plan.plan_code).toBe("PLAN-CREATE1");
    expect(String(plan.price_kobo)).toBe("250000000");
    expect(plan.created_by_actor_id).toBe(actorUserId);
    expect(plan.status).toBe("ACTIVE");

    const audit = firstRow(
      (
        await sql.query<{
          action_code: string;
          institution_id: string | null;
          target_entity_type: string;
          target_entity_id: string;
          resulting_state_jsonb: { price_kobo: number; status: string };
          outcome: string;
        }>(
          `SELECT action_code, institution_id, target_entity_type, target_entity_id,
                  resulting_state_jsonb, outcome
           FROM audit_logs WHERE target_entity_id = $1
           ORDER BY sequence_num DESC LIMIT 1`,
          [result.id],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("PLAN_CREATED");
    expect(audit.institution_id).toBeNull();
    expect(audit.target_entity_type).toBe("subscription_plans");
    expect(audit.target_entity_id).toBe(result.id);
    expect(audit.resulting_state_jsonb.price_kobo).toBe(250_000_000);
    expect(audit.resulting_state_jsonb.status).toBe("ACTIVE");
    expect(audit.outcome).toBe("SUCCESS");
  });

  it("maps duplicate plan code and plan name to 400 field errors", async () => {
    const first = createBody("DUP1");
    await service.createPlan({
      body: first,
      actor,
      tenantContext: platformAdminContext,
    });

    const duplicateCode = await service
      .createPlan({
        body: createBody("DUP2", {
          plan_code: first.plan_code,
          plan_name: "Plan DUP2",
        }),
        actor,
        tenantContext: platformAdminContext,
      })
      .catch((error: unknown) => error);

    expect(duplicateCode).toBeInstanceOf(AppError);
    expect((duplicateCode as AppError).code).toBe(
      ERROR_CODES.VALIDATION_ERROR,
    );
    expect((duplicateCode as AppError).fieldErrors).toContainEqual({
      field: "plan_code",
      message: "plan_code is already in use.",
    });

    const duplicateName = await service
      .createPlan({
        body: createBody("DUP3", {
          plan_code: "PLAN-DUP3",
          plan_name: first.plan_name,
        }),
        actor,
        tenantContext: platformAdminContext,
      })
      .catch((error: unknown) => error);

    expect(duplicateName).toBeInstanceOf(AppError);
    expect((duplicateName as AppError).fieldErrors).toContainEqual({
      field: "plan_name",
      message: "plan_name is already in use.",
    });
  });
});

describe("SubscriptionPlanService.listPlans (F-02 §D)", () => {
  it("returns every status and derives subscribed institution counts", async () => {
    const subscribed = await service.createPlan({
      body: createBody("LIST1", { status: PlanStatus.ACTIVE }),
      actor,
      tenantContext: platformAdminContext,
    });
    const unsubscribed = await service.createPlan({
      body: createBody("LIST2"),
      actor,
      tenantContext: platformAdminContext,
    });
    const archived = await service.updatePlan({
      planId: (
        await service.createPlan({
          body: createBody("LIST3", { status: PlanStatus.ACTIVE }),
          actor,
          tenantContext: platformAdminContext,
        })
      ).id,
      body: { status: PlanStatus.ARCHIVED },
      actor,
      tenantContext: platformAdminContext,
    });

    const institutionId = await seedInstitution("LIST1");
    await seedSubscription(institutionId, subscribed.id, 250_000_000n, 5000);

    const plans = await service.listPlans();
    const byId = new Map(plans.map((plan) => [plan.id, plan]));

    expect(byId.get(subscribed.id)?.subscribed_institutions_count).toBe(1);
    expect(byId.get(unsubscribed.id)?.subscribed_institutions_count).toBe(0);
    expect(byId.get(archived.id)?.status).toBe(PlanStatus.ARCHIVED);
    expect(plans.some((plan) => plan.status === PlanStatus.DRAFT)).toBe(true);
    expect(plans.some((plan) => plan.status === PlanStatus.ACTIVE)).toBe(true);
    expect(plans.some((plan) => plan.status === PlanStatus.ARCHIVED)).toBe(true);
  });
});

describe("SubscriptionPlanService.updatePlan (FR-008, FR-009)", () => {
  it("updates the catalogue row and records previous/resulting state", async () => {
    const created = await service.createPlan({
      body: createBody("UPDATE1"),
      actor,
      tenantContext: platformAdminContext,
    });

    const body: UpdateSubscriptionPlanBody = {
      price_kobo: 300_000_000,
      description: "Updated annual licence.",
      status: PlanStatus.ACTIVE,
    };
    const updated = await service.updatePlan({
      planId: created.id,
      body,
      actor,
      tenantContext: platformAdminContext,
    });

    expect(updated).toMatchObject({
      plan_code: created.plan_code,
      price_kobo: 300_000_000,
      description: "Updated annual licence.",
      status: PlanStatus.ACTIVE,
    });

    const audit = firstRow(
      (
        await sql.query<{
          action_code: string;
          previous_state_jsonb: { price_kobo: number; status: string };
          resulting_state_jsonb: { price_kobo: number; status: string };
        }>(
          `SELECT action_code, previous_state_jsonb, resulting_state_jsonb
           FROM audit_logs WHERE target_entity_id = $1
           ORDER BY sequence_num DESC LIMIT 1`,
          [created.id],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("PLAN_UPDATED");
    expect(audit.previous_state_jsonb.price_kobo).toBe(250_000_000);
    expect(audit.previous_state_jsonb.status).toBe("DRAFT");
    expect(audit.resulting_state_jsonb.price_kobo).toBe(300_000_000);
    expect(audit.resulting_state_jsonb.status).toBe("ACTIVE");
  });

  it("returns 404 for an unknown plan id", async () => {
    const missing = await service
      .updatePlan({
        planId: "018f2f7a-8a3c-7c4b-9d2e-3f4a5b6c7d8e",
        body: { description: "nothing" },
        actor,
        tenantContext: platformAdminContext,
      })
      .catch((error: unknown) => error);

    expect(missing).toBeInstanceOf(AppError);
    expect((missing as AppError).code).toBe(ERROR_CODES.RESOURCE_NOT_FOUND);
  });

  it("archives an in-use plan without touching the institution subscription (AC-F02-02)", async () => {
    const created = await service.createPlan({
      body: createBody("ARCHIVE1", { status: PlanStatus.ACTIVE }),
      actor,
      tenantContext: platformAdminContext,
    });
    const institutionId = await seedInstitution("ARCH1");
    await seedSubscription(institutionId, created.id, 100_000n, 10);

    const archived = await service.updatePlan({
      planId: created.id,
      body: { status: PlanStatus.ARCHIVED },
      actor,
      tenantContext: platformAdminContext,
    });
    expect(archived.status).toBe(PlanStatus.ARCHIVED);
    expect(archived.subscribed_institutions_count).toBe(1);

    const subscription = firstRow(
      (
        await sql.query<{
          plan_id: string;
          contracted_price_kobo: string;
          contracted_max_users: number;
          subscription_status: string;
        }>(
          `SELECT plan_id, contracted_price_kobo, contracted_max_users, subscription_status
           FROM institutional_subscriptions WHERE institution_id = $1`,
          [institutionId],
        )
      ).rows,
    );
    expect(subscription.plan_id).toBe(created.id);
    expect(String(subscription.contracted_price_kobo)).toBe("100000");
    expect(subscription.contracted_max_users).toBe(10);
    expect(subscription.subscription_status).toBe("PENDING_PAYMENT");

    const audit = firstRow(
      (
        await sql.query<{
          action_code: string;
          previous_state_jsonb: { status: string };
          resulting_state_jsonb: { status: string };
        }>(
          `SELECT action_code, previous_state_jsonb, resulting_state_jsonb
           FROM audit_logs WHERE target_entity_id = $1
           ORDER BY sequence_num DESC LIMIT 1`,
          [created.id],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("PLAN_ARCHIVED");
    expect(audit.previous_state_jsonb.status).toBe("ACTIVE");
    expect(audit.resulting_state_jsonb.status).toBe("ARCHIVED");

    // FR-009/DAT-01: even a direct delete is blocked while a subscription
    // references the plan; the application exposes no DELETE route at all.
    await expect(
      sql.query(`DELETE FROM subscription_plans WHERE id = $1`, [created.id]),
    ).rejects.toThrow(/foreign key|violates/i);
  });
});
