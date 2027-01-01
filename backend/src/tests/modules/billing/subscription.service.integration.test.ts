import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  PlanBillingInterval,
  PlanStatus,
  RoleCode,
  SubscriptionStatus,
} from "@clario/shared-contracts";
import { Client } from "pg";
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "../../../generated/prisma/client.js";
import { appendAuditRecord } from "../../../infrastructure/audit/audit-writer.js";
import {
  withInstitutionScopeTransaction,
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { SubscriptionPlanService } from "../../../modules/billing/subscription-plan.service.js";
import { SubscriptionService } from "../../../modules/billing/subscription.service.js";
import type { BillingActor } from "../../../modules/billing/subscription-plan.types.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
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
let service: SubscriptionService;
let planService: SubscriptionPlanService;
let actor: BillingActor;
let clock: Date;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

async function seedInstitution(code: string): Promise<string> {
  const result = await sql.query<{ id: string }>(
    `INSERT INTO institutions (
       name, code_slug, primary_contact_name, primary_contact_email, account_status
     ) VALUES ($1, $2, 'Sub Test Contact', $3, 'ACTIVE')
     RETURNING id`,
    [
      `Subscription Test University ${code}`,
      code.slice(0, 20),
      `sub-${code.toLowerCase()}@example.edu`,
    ],
  );
  return firstRow(result.rows).id;
}

async function seedPlan(
  code: string,
  overrides: { maxUsers?: number; status?: PlanStatus.DRAFT | PlanStatus.ACTIVE } = {},
): Promise<string> {
  const plan = await planService.createPlan({
    body: {
      plan_code: `SUB-${code}`,
      plan_name: `Sub Plan ${code}`,
      description: null,
      price_kobo: 100_000_000,
      billing_interval: PlanBillingInterval.ANNUAL,
      billing_duration_days: 365,
      max_user_capacity: overrides.maxUsers ?? 5000,
      status: overrides.status ?? PlanStatus.ACTIVE,
    },
    actor,
    tenantContext: platformAdminContext,
  });
  return plan.id;
}

const BILLING = {
  billing_legal_name: "Subscription Test University",
  billing_email: "billing@example.edu",
};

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
  for (const migration of migrations) {
    const statement = await readFile(
      join(MIGRATIONS_DIR, migration, "migration.sql"),
      "utf8",
    );
    await sql.query(statement);
  }

  const actorRows = await sql.query<{ id: string }>(
    `INSERT INTO users (is_platform_admin, mfa_required, full_name, email, account_status)
     VALUES (TRUE, TRUE, 'Subscription Platform Actor', 'sub-actor@clario.test', 'ACTIVE')
     RETURNING id`,
  );
  actor = {
    userId: firstRow(actorRows.rows).id,
    activeRole: RoleCode.PLATFORM_ADMIN,
    ip: "203.0.113.9",
  };

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  const dependencies = {
    prisma: db,
    runInTenantTransaction: ((context, handler, options) =>
      withTenantTransaction(context, handler, {
        client: db,
        ...options,
      })) as typeof withTenantTransaction,
    runInInstitutionScopeTransaction: ((institutionId, handler, options) =>
      withInstitutionScopeTransaction(institutionId, handler, {
        client: db,
        ...options,
      })) as typeof withInstitutionScopeTransaction,
    auditWriter: { appendAuditRecord },
  };
  clock = new Date("2026-11-01T00:00:00.000Z");
  service = new SubscriptionService({
    dependencies,
    now: () => clock,
  });
  planService = new SubscriptionPlanService({ dependencies });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("SubscriptionService lifecycle (FR-010-FR-016)", () => {
  it("assigns + activates with contracted snapshot, audit and outbox", async () => {
    const institutionId = await seedInstitution("LIFE1");
    const planId = await seedPlan("LIFE1");

    const assigned = await service.assignSubscription({
      institutionId,
      actor,
      body: {
        plan_id: planId,
        activate: true,
        current_period_start: "2026-11-01T00:00:00.000Z",
        current_period_end: "2026-11-30T22:59:59.000Z",
        reason: "Offline bank transfer verified.",
        ...BILLING,
      },
    });
    expect(assigned.subscription_status).toBe(SubscriptionStatus.ACTIVE);
    expect(assigned.contracted_price_kobo).toBe(100_000_000);
    expect(assigned.contracted_max_users).toBe(5000);
    expect(assigned.effective_grace_period_days).toBe(14);

    const audit = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE target_entity_id = $1`,
      [assigned.id],
    );
    expect(audit.rows.map((r) => r.action_code)).toContain(
      "SUBSCRIPTION_ASSIGNED",
    );
    const outbox = await sql.query<{ event_type: string }>(
      `SELECT event_type FROM transactional_outbox_events WHERE aggregate_id = $1`,
      [assigned.id],
    );
    expect(outbox.rows.map((r) => r.event_type)).toContain(
      "SUBSCRIPTION_STATUS_CHANGED",
    );

    // Clock passes period end: lazy reconciliation enters grace (AC-F04-01).
    clock = new Date("2026-12-05T00:00:00.000Z");
    const billing = await service.getInstitutionBilling({ institutionId });
    expect(billing.subscription?.subscription_status).toBe(
      SubscriptionStatus.GRACE_PERIOD,
    );
    expect(billing.subscription?.grace_period_end_utc).toBe(
      "2026-12-14T22:59:59.000Z",
    );
    expect(billing.subscription?.expiry_warning).toBe(true);
    expect(billing.payment_history).toEqual([]);

    // Clock passes grace end: expired, persisted by the sweep.
    clock = new Date("2026-12-20T00:00:00.000Z");
    const transitions = await service.sweepExpiredSubscriptions();
    expect(transitions).toBeGreaterThanOrEqual(1);
    const listed = await service.listSubscriptions({
      query: { status: SubscriptionStatus.EXPIRED },
    });
    expect(listed.some((s) => s.id === assigned.id)).toBe(true);

    // Manual renewal reactivates with a fresh period.
    const renewed = await service.changeSubscriptionStatus({
      subscriptionId: assigned.id,
      actor,
      body: {
        target_status: SubscriptionStatus.ACTIVE,
        reason: "Renewal transfer verified.",
        current_period_start: "2026-12-20T00:00:00.000Z",
        current_period_end: "2027-12-20T00:00:00.000Z",
      },
    });
    expect(renewed.subscription_status).toBe(SubscriptionStatus.ACTIVE);
    expect(renewed.grace_period_end_utc).toBeNull();
    clock = new Date("2026-11-01T00:00:00.000Z");
  });

  it("rejects archived plans and capacity below active users (AC-F03-02)", async () => {
    const institutionId = await seedInstitution("CAP1");
    const archivedPlanId = await seedPlan("CAPARCH", {
      status: PlanStatus.DRAFT,
    });
    await expect(
      service.assignSubscription({
        institutionId,
        actor,
        body: { plan_id: archivedPlanId, activate: false, ...BILLING },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Two active users, plan capacity 1.
    for (const suffix of ["a", "b"]) {
      await sql.query(
        `INSERT INTO users (institution_id, institutional_id_number, full_name, email, account_status)
         VALUES ($1, $2, 'Cap User', $3, 'ACTIVE')`,
        [institutionId, `CAP/${suffix}`, `cap-${suffix}@example.edu`],
      );
    }
    const smallPlanId = await seedPlan("CAPSMALL", { maxUsers: 1 });
    await expect(
      service.selectPlan({
        institutionId,
        actor: { ...actor, activeRole: RoleCode.INSTITUTIONAL_ADMIN },
        body: { plan_id: smallPlanId, ...BILLING },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("select-plan parks in PENDING_PAYMENT; billing profile updates (FR-012/FR-013)", async () => {
    const institutionId = await seedInstitution("SEL1");
    const planId = await seedPlan("SEL1");
    const iaActor = { ...actor, activeRole: RoleCode.INSTITUTIONAL_ADMIN };

    const selected = await service.selectPlan({
      institutionId,
      actor: iaActor,
      body: { plan_id: planId, ...BILLING },
    });
    expect(selected.subscription_status).toBe(
      SubscriptionStatus.PENDING_PAYMENT,
    );

    const updated = await service.updateBillingProfile({
      institutionId,
      actor: iaActor,
      body: {
        billing_legal_name: "Renamed University Ltd",
        billing_email: "finance@example.edu",
      },
    });
    expect(updated.billing_legal_name).toBe("Renamed University Ltd");
    expect(updated.billing_email).toBe("finance@example.edu");
  });

  it("grace settings + override recalculate and audit (FR-015, FR-017)", async () => {
    const settings = await service.updateGracePeriodSettings({
      actor,
      tenantContext: platformAdminContext,
      body: {
        default_grace_period_days: 7,
        expired_permissions: { allow_academic_writes: false },
      },
    });
    expect(settings.default_grace_period_days).toBe(7);
    expect(settings.expired_permissions["allow_academic_writes"]).toBe(false);

    const institutionId = await seedInstitution("GRACE1");
    const planId = await seedPlan("GRACE1");
    const assigned = await service.assignSubscription({
      institutionId,
      actor,
      body: {
        plan_id: planId,
        activate: true,
        current_period_start: "2026-11-01T00:00:00.000Z",
        current_period_end: "2026-11-30T22:59:59.000Z",
        ...BILLING,
      },
    });
    const overridden = await service.setGraceOverride({
      subscriptionId: assigned.id,
      actor,
      body: {
        override_grace_period_days: 30,
        justification: "Senate approval cycle runs long this year.",
      },
    });
    expect(overridden.effective_grace_period_days).toBe(30);
    expect(overridden.override_justification).toContain("Senate");

    // Restore default for other tests.
    await service.updateGracePeriodSettings({
      actor,
      tenantContext: platformAdminContext,
      body: { default_grace_period_days: 14 },
    });
  });

  it("cross-tenant isolation: another institution sees no subscription (AC-F03-03)", async () => {
    const institutionA = await seedInstitution("ISOA");
    const institutionB = await seedInstitution("ISOB");
    const planId = await seedPlan("ISO1");
    await service.assignSubscription({
      institutionId: institutionA,
      actor,
      body: { plan_id: planId, activate: true, ...BILLING },
    });

    const billingB = await service.getInstitutionBilling({
      institutionId: institutionB,
    });
    expect(billingB.subscription).toBeNull();

    // RLS: raw scoped read under B cannot see A's row.
    const visible = await withInstitutionScopeTransaction(
      institutionB,
      (tx) => tx.institutional_subscriptions.findMany(),
      { client: db },
    );
    expect(visible).toEqual([]);
  });

  it("manual transition validation rejects illegal moves", async () => {
    const institutionId = await seedInstitution("TRANS1");
    const planId = await seedPlan("TRANS1");
    const assigned = await service.assignSubscription({
      institutionId,
      actor,
      body: { plan_id: planId, activate: false, ...BILLING },
    });
    await expect(
      service.changeSubscriptionStatus({
        subscriptionId: assigned.id,
        actor,
        body: { target_status: SubscriptionStatus.EXPIRED },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const cancelled = await service.changeSubscriptionStatus({
      subscriptionId: assigned.id,
      actor,
      body: {
        target_status: SubscriptionStatus.CANCELLED,
        reason: "Institution withdrew.",
      },
    });
    expect(cancelled.subscription_status).toBe(SubscriptionStatus.CANCELLED);
  });
});
