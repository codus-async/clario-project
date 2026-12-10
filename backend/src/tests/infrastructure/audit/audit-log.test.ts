import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { RoleCode } from "@clario/shared-contracts";
import { Client } from "pg";
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient, type Prisma } from "../../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  writeAuditLog,
} from "../../../infrastructure/audit/audit-log.js";
import {
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "Clario_Dev_DB_2026_StrongPassword";
const POSTGRES_DB = "clario";

const ZERO_HASH = "0".repeat(64);

/** Platform-admin scope: cross-tenant, not bound to a single institution. */
const platformAdminContext: TenantContext = {
  institutionId: null,
  isPlatformAdmin: true,
  activeRole: RoleCode.PLATFORM_ADMIN,
  coordinatorAppointmentId: null,
};

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;

let alphaInstitutionId: string;
let betaInstitutionId: string;

function platformTx<T>(
  handler: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return withTenantTransaction(platformAdminContext, handler, { client: db });
}

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

function collectErrorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current instanceof Error; depth += 1) {
    parts.push(current.message);
    const meta = (current as Error & { meta?: unknown }).meta;
    if (meta !== undefined && meta !== null) {
      parts.push(typeof meta === "string" ? meta : JSON.stringify(meta));
    }
    current = current.cause;
  }
  if (current !== undefined && current !== null) {
    parts.push(typeof current === "string" ? current : JSON.stringify(current));
  }
  return parts.join(" | ");
}

async function expectDatabaseError(
  action: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  let caught: unknown;
  let rejected = false;
  try {
    await action;
  } catch (error) {
    caught = error;
    rejected = true;
  }
  expect(rejected, "expected the database operation to be rejected").toBe(true);
  expect(collectErrorText(caught)).toMatch(pattern);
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

  const institutions = await sql.query<{ id: string }>(
    `INSERT INTO institutions (name, code_slug, primary_contact_name, primary_contact_email)
     VALUES ('Audit Institution Alpha', 'AUDA', 'Alpha Contact', 'audit-alpha@example.edu'),
            ('Audit Institution Beta', 'AUDB', 'Beta Contact', 'audit-beta@example.edu')
     RETURNING id`,
  );
  alphaInstitutionId = firstRow(institutions.rows).id;
  betaInstitutionId = institutions.rows[1]?.id ?? "";
  expect(betaInstitutionId).not.toBe("");

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("writeAuditLog (F-82, FR-281)", () => {
  it("lets the database compute the per-tenant hash chain on insert", async () => {
    const first = await platformTx((tx) =>
      writeAuditLog(tx, {
        actorUserId: null,
        actorRole: RoleCode.PLATFORM_ADMIN,
        institutionId: alphaInstitutionId,
        actionCode: AUDIT_ACTIONS.INSTITUTION_CREATED,
        targetEntityType: "institutions",
        targetEntityId: alphaInstitutionId,
        resultingState: { account_status: "PENDING_ACTIVATION" },
        outcome: "SUCCESS",
      }),
    );
    expect(first.id).toBeTruthy();
    expect(typeof first.sequenceNum).toBe("bigint");

    const firstRowResult = await sql.query<{
      previous_row_hash: string;
      row_integrity_hash: string;
    }>(
      `SELECT previous_row_hash, row_integrity_hash FROM audit_logs WHERE id = $1`,
      [first.id],
    );
    const firstRowStored = firstRow(firstRowResult.rows);
    expect(firstRowStored.previous_row_hash).toBe(ZERO_HASH);
    expect(firstRowStored.row_integrity_hash).toMatch(/^[0-9a-f]{64}$/);

    // Second insert in the same tenant chains onto the first row's hash.
    const second = await platformTx((tx) =>
      writeAuditLog(tx, {
        actorUserId: null,
        actorRole: RoleCode.PLATFORM_ADMIN,
        institutionId: alphaInstitutionId,
        actionCode: AUDIT_ACTIONS.INSTITUTION_STATUS_CHANGED,
        targetEntityType: "institutions",
        targetEntityId: alphaInstitutionId,
        previousState: { account_status: "PENDING_ACTIVATION" },
        resultingState: { account_status: "ACTIVE" },
        justificationReason: "Go-live approved after onboarding review.",
        outcome: "SUCCESS",
      }),
    );
    const secondRowResult = await sql.query<{ previous_row_hash: string }>(
      `SELECT previous_row_hash FROM audit_logs WHERE id = $1`,
      [second.id],
    );
    expect(firstRow(secondRowResult.rows).previous_row_hash).toBe(
      firstRowStored.row_integrity_hash,
    );

    // A different tenant starts its own chain from the zero hash.
    const beta = await platformTx((tx) =>
      writeAuditLog(tx, {
        actorUserId: null,
        actorRole: RoleCode.PLATFORM_ADMIN,
        institutionId: betaInstitutionId,
        actionCode: AUDIT_ACTIONS.INSTITUTION_CREATED,
        targetEntityType: "institutions",
        targetEntityId: betaInstitutionId,
        resultingState: { account_status: "PENDING_ACTIVATION" },
        outcome: "SUCCESS",
      }),
    );
    const betaRowResult = await sql.query<{ previous_row_hash: string }>(
      `SELECT previous_row_hash FROM audit_logs WHERE id = $1`,
      [beta.id],
    );
    expect(firstRow(betaRowResult.rows).previous_row_hash).toBe(ZERO_HASH);
  });

  it("rejects updates and deletes through the tamper-protection trigger", async () => {
    const entry = await platformTx((tx) =>
      writeAuditLog(tx, {
        actorUserId: null,
        actorRole: RoleCode.PLATFORM_ADMIN,
        institutionId: alphaInstitutionId,
        actionCode: AUDIT_ACTIONS.INSTITUTION_METADATA_UPDATED,
        targetEntityType: "institutions",
        targetEntityId: alphaInstitutionId,
        resultingState: { name: "Audit Institution Alpha" },
        outcome: "SUCCESS",
      }),
    );

    await expectDatabaseError(
      sql.query(`UPDATE audit_logs SET action_code = 'TAMPERED' WHERE id = $1`, [
        entry.id,
      ]),
      /TAMPER_PROTECTION_VIOLATION/,
    );
    await expectDatabaseError(
      sql.query(`DELETE FROM audit_logs WHERE id = $1`, [entry.id]),
      /TAMPER_PROTECTION_VIOLATION/,
    );

    const unchanged = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE id = $1`,
      [entry.id],
    );
    expect(firstRow(unchanged.rows).action_code).toBe(
      AUDIT_ACTIONS.INSTITUTION_METADATA_UPDATED,
    );
  });
});
