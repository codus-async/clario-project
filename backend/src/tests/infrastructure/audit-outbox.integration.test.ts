import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { RoleCode } from "@clario/shared-contracts";
import express from "express";
import { Client } from "pg";
import pino from "pino";
import request from "supertest";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { errorHandler } from "../../middleware/error-handler.js";
import { requestContextMiddleware } from "../../middleware/request-context.middleware.js";
import { PrismaClient } from "../../generated/prisma/client.js";
import {
  AuditWriter,
  appendAuditRecord,
} from "../../infrastructure/audit/audit-writer.js";
import { withTenantTransaction } from "../../infrastructure/database/tenant-transaction.js";
import type {
  EmailMessage,
  EmailSender,
  EmailSendResult,
} from "../../infrastructure/outbox/email-sender.js";
import { EmailTemplateRenderer } from "../../infrastructure/outbox/email-templates.js";
import { AUTH_PASSWORD_RESET_REQUESTED_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import {
  OutboxRelay,
  PrismaOutboxEventStore,
} from "../../infrastructure/outbox/outbox-relay.js";
import { PayloadCipher } from "../../infrastructure/security/payload-cipher.js";
import {
  inactivityTimeoutMinutesFor,
} from "../../modules/auth/auth.config.js";
import type { AuthSessionContext } from "../../modules/auth/auth.types.js";
import { createPepSecurityEventSink } from "../../modules/access-control/pep.audit-sink.js";
import { createPolicyEnforcementPoint } from "../../modules/access-control/pep.middleware.js";
import { testAuthConfig } from "../modules/auth/auth.fakes.js";

/**
 * Step 0 enablers against real PostgreSQL: the F-82 audit writer (hash
 * chain, tamper resistance, PEP denial capture) and the F-71 outbox relay
 * (dispatch once, payload purge, failure leaves the event for retry).
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "Clario_Dev_DB_2026_StrongPassword";
const POSTGRES_DB = "clario";
const OUTBOX_KEY = "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=";
const ZERO_HASH = "0".repeat(64);
const silentLogger = pino({ level: "silent" });

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let institutionAId: string;
let institutionBId: string;
let adminUserId: string;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

async function seedInstitution(code: string): Promise<string> {
  const result = await sql.query<{ id: string }>(
    `INSERT INTO institutions (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Contact', $3, 'ACTIVE') RETURNING id`,
    [`Institution ${code}`, code, `${code.toLowerCase()}@example.edu`],
  );
  return firstRow(result.rows).id;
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

  institutionAId = await seedInstitution("ENBA");
  institutionBId = await seedInstitution("ENBB");

  const user = await sql.query<{ id: string }>(
    `INSERT INTO users (institution_id, full_name, email, institutional_id_number, account_status, mfa_required, mfa_enrolled)
     VALUES ($1, 'Ada Admin', 'ada.admin@example.edu', 'ENBA/STAFF/0001', 'ACTIVE', true, true)
     RETURNING id`,
    [institutionAId],
  );
  adminUserId = firstRow(user.rows).id;

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("F-82 audit writer", () => {
  it("chains sequential writes per institution, with a separate platform chain", async () => {
    const writer = new AuditWriter(db);
    const targetId = randomUUID();

    const first = await writer.append({
      institutionId: institutionAId,
      actorUserId: adminUserId,
      actorRole: "INSTITUTIONAL_ADMIN",
      actionCode: "TEST_FIRST",
      targetEntityType: "user",
      targetEntityId: targetId,
      previousState: { status: "INVITED" },
      resultingState: { status: "ACTIVE" },
      outcome: "SUCCESS",
    });
    expect(first.previousRowHash).toBe(ZERO_HASH);
    expect(first.rowIntegrityHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.rowIntegrityHash).not.toBe(ZERO_HASH);

    const second = await writer.append({
      institutionId: institutionAId,
      actorUserId: adminUserId,
      actorRole: "INSTITUTIONAL_ADMIN",
      actionCode: "TEST_SECOND",
      targetEntityType: "user",
      targetEntityId: targetId,
      outcome: "SUCCESS",
    });
    expect(second.previousRowHash).toBe(first.rowIntegrityHash);
    expect(second.sequenceNum).toBeGreaterThan(first.sequenceNum);

    // Another institution starts its own chain; platform rows (NULL
    // institution) chain separately again.
    const otherTenant = await writer.append({
      institutionId: institutionBId,
      actorRole: "INSTITUTIONAL_ADMIN",
      actionCode: "TEST_OTHER_TENANT",
      targetEntityType: "user",
      targetEntityId: targetId,
      outcome: "SUCCESS",
    });
    expect(otherTenant.previousRowHash).toBe(ZERO_HASH);

    const platform = await writer.append({
      institutionId: null,
      actorRole: "PLATFORM_ADMIN",
      actionCode: "TEST_PLATFORM",
      targetEntityType: "institution",
      targetEntityId: institutionAId,
      outcome: "SUCCESS",
    });
    expect(platform.previousRowHash).toBe(ZERO_HASH);
  });

  it("commits with the caller's tenant transaction and rolls back with it", async () => {
    const context = {
      institutionId: institutionAId,
      isPlatformAdmin: false,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      coordinatorAppointmentId: null,
    };
    const targetId = randomUUID();

    const committed = await withTenantTransaction(
      context,
      (tx) =>
        appendAuditRecord(tx, {
          institutionId: institutionAId,
          actorUserId: adminUserId,
          actorRole: "INSTITUTIONAL_ADMIN",
          actionCode: "TEST_IN_TENANT_TX",
          targetEntityType: "user",
          targetEntityId: targetId,
          outcome: "SUCCESS",
        }),
      { client: db },
    );
    expect(committed.rowIntegrityHash).toMatch(/^[0-9a-f]{64}$/);

    await expect(
      withTenantTransaction(
        context,
        async (tx) => {
          await appendAuditRecord(tx, {
            institutionId: institutionAId,
            actorRole: "INSTITUTIONAL_ADMIN",
            actionCode: "TEST_ROLLED_BACK",
            targetEntityType: "user",
            targetEntityId: targetId,
            outcome: "SUCCESS",
          });
          throw new Error("business failure");
        },
        { client: db },
      ),
    ).rejects.toThrow("business failure");

    const rows = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE target_entity_id = $1 ORDER BY sequence_num`,
      [targetId],
    );
    expect(rows.rows.map((row) => row.action_code)).toEqual([
      "TEST_IN_TENANT_TX",
    ]);
  });

  it("tamper protection still rejects updates and deletes (AC-F82-02)", async () => {
    const writer = new AuditWriter(db);
    const record = await writer.append({
      institutionId: institutionAId,
      actorRole: "INSTITUTIONAL_ADMIN",
      actionCode: "TEST_TAMPER_TARGET",
      targetEntityType: "user",
      targetEntityId: adminUserId,
      outcome: "SUCCESS",
    });

    await expect(
      sql.query(`UPDATE audit_logs SET action_code = 'TAMPERED' WHERE id = $1`, [
        record.id,
      ]),
    ).rejects.toThrow(/TAMPER_PROTECTION_VIOLATION/);
    await expect(
      sql.query(`DELETE FROM audit_logs WHERE id = $1`, [record.id]),
    ).rejects.toThrow(/TAMPER_PROTECTION_VIOLATION/);

    const unchanged = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE id = $1`,
      [record.id],
    );
    expect(firstRow(unchanged.rows).action_code).toBe("TEST_TAMPER_TARGET");
  });

  it("a PEP denial lands in audit_logs as a DENIED security event", async () => {
    const session: AuthSessionContext = {
      sessionId: randomUUID(),
      userId: adminUserId,
      fullName: "Ada Admin",
      email: "ada.admin@example.edu",
      institutionalIdNumber: null,
      institutionId: institutionAId,
      institutionName: "Institution ENBA",
      institutionCode: "ENBA",
      institutionTimezone: "Africa/Lagos",
      subscriptionStatus: null,
      gracePeriodEndsAtUtc: null,
      assignedRoles: [RoleCode.INSTITUTIONAL_ADMIN],
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      mfaRequired: true,
      mfaEnrolled: true,
      mfaVerified: true,
      coordinatorAppointments: [],
      activeCoordinatorScope: null,
      inactivityTimeoutMinutes: inactivityTimeoutMinutesFor(
        testAuthConfig,
        RoleCode.INSTITUTIONAL_ADMIN,
      ),
      expiresAtUtc: new Date(Date.now() + 60 * 60_000).toISOString(),
    };

    const app = express();
    app.use(requestContextMiddleware);
    app.use(express.json());
    app.use(
      createPolicyEnforcementPoint({
        session: { resolveSession: async () => session },
        authConfig: testAuthConfig,
        securityEvents: createPepSecurityEventSink({
          auditWriter: new AuditWriter(db),
          logger: silentLogger,
        }),
      }),
    );
    app.get("/api/v1/projects/:id/documents", (_req, res) => {
      res.status(200).json({ ok: true });
    });
    app.use(errorHandler);

    const response = await request(app).get(
      `/api/v1/projects/${randomUUID()}/documents`,
    );
    expect(response.status).toBe(403);

    const rows = await sql.query<{
      institution_id: string;
      actor_user_id: string;
      actor_role: string;
      outcome: string;
      resulting_state_jsonb: { gate: string; code: string; path: string };
      row_integrity_hash: string;
    }>(
      `SELECT institution_id, actor_user_id, actor_role, outcome,
              resulting_state_jsonb, row_integrity_hash
       FROM audit_logs
       WHERE action_code = 'UNAUTHORIZED_ACCESS_ATTEMPT'
         AND institution_id = $1
       ORDER BY sequence_num DESC LIMIT 1`,
      [institutionAId],
    );
    const row = firstRow(rows.rows);
    expect(row.actor_user_id).toBe(adminUserId);
    expect(row.actor_role).toBe("INSTITUTIONAL_ADMIN");
    expect(row.outcome).toBe("DENIED");
    expect(row.resulting_state_jsonb.code).toBe(
      "CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED",
    );
    expect(row.resulting_state_jsonb.path).toContain("/documents");
    expect(row.row_integrity_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("F-71 outbox relay", () => {
  class RecordingSender implements EmailSender {
    readonly messages: EmailMessage[] = [];
    failuresRemaining = 0;

    async send(message: EmailMessage): Promise<EmailSendResult> {
      if (this.failuresRemaining > 0) {
        this.failuresRemaining -= 1;
        throw new Error("email provider unreachable");
      }
      this.messages.push(message);
      return { providerMessageId: null };
    }
  }

  function makeRelay(sender: EmailSender, now: () => number = () => 0) {
    return new OutboxRelay({
      store: new PrismaOutboxEventStore(db),
      renderer: new EmailTemplateRenderer({
        cipher: new PayloadCipher(OUTBOX_KEY),
        appBaseUrl: "https://clario.example.edu",
      }),
      emailSender: sender,
      logger: silentLogger,
      retryBaseDelayMs: 1_000,
      now,
    });
  }

  async function insertResetEvent(rawToken: string): Promise<string> {
    const cipher = new PayloadCipher(OUTBOX_KEY);
    const result = await sql.query<{ id: string }>(
      `INSERT INTO transactional_outbox_events
         (institution_id, event_type, aggregate_type, aggregate_id, payload_jsonb)
       VALUES ($1, $2, 'user', $3, $4::jsonb)
       RETURNING id`,
      [
        institutionAId,
        AUTH_PASSWORD_RESET_REQUESTED_EVENT,
        adminUserId,
        JSON.stringify({
          email: "ada.admin@example.edu",
          full_name: "Ada Admin",
          token_encrypted: cipher.encrypt(
            rawToken,
            `${adminUserId}|${AUTH_PASSWORD_RESET_REQUESTED_EVENT}`,
          ),
          expires_at_utc: new Date(Date.now() + 30 * 60_000).toISOString(),
        }),
      ],
    );
    return firstRow(result.rows).id;
  }

  async function eventRow(id: string) {
    const result = await sql.query<{
      processed: boolean;
      processed_at: Date | null;
      payload_jsonb: Record<string, unknown>;
    }>(
      `SELECT processed, processed_at, payload_jsonb
       FROM transactional_outbox_events WHERE id = $1`,
      [id],
    );
    return firstRow(result.rows);
  }

  it("dispatches once, purges the payload, and a replay sends nothing (AC-F71-01)", async () => {
    const eventId = await insertResetEvent("integration-reset-token");
    const sender = new RecordingSender();
    const relay = makeRelay(sender);

    const first = await relay.dispatchPending();
    expect(first.dispatched).toBe(1);
    expect(sender.messages).toHaveLength(1);
    expect(sender.messages[0]?.to).toBe("ada.admin@example.edu");
    expect(sender.messages[0]?.text).toContain("integration-reset-token");
    expect(sender.messages[0]?.idempotencyKey).toBe(eventId);

    const row = await eventRow(eventId);
    expect(row.processed).toBe(true);
    expect(row.processed_at).not.toBeNull();
    expect(row.payload_jsonb).toEqual({
      purged: true,
      event_type: AUTH_PASSWORD_RESET_REQUESTED_EVENT,
    });

    // Relay restart / replay over the same table.
    const replay = await makeRelay(sender).dispatchPending();
    expect(replay.dispatched).toBe(0);
    expect(sender.messages).toHaveLength(1);
  });

  it("a provider failure leaves the event unprocessed for retry (AC-F71-02)", async () => {
    const eventId = await insertResetEvent("retry-reset-token");
    const sender = new RecordingSender();
    sender.failuresRemaining = 1;

    let now = 0;
    const relay = makeRelay(sender, () => now);

    const failed = await relay.dispatchPending();
    expect(failed).toMatchObject({ dispatched: 0, failed: 1 });
    const afterFailure = await eventRow(eventId);
    expect(afterFailure.processed).toBe(false);
    expect(afterFailure.payload_jsonb).toHaveProperty("token_encrypted");
    expect(sender.messages).toHaveLength(0);

    now = 1_001;
    const retried = await relay.dispatchPending();
    expect(retried).toMatchObject({ dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);
    expect((await eventRow(eventId)).processed).toBe(true);
  });
});
