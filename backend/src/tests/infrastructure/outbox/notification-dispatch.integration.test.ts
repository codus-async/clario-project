import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import pino from "pino";
import { GenericContainer, Wait, type StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PrismaClient } from "../../../generated/prisma/client.js";
import type {
  EmailMessage,
  EmailSender,
  EmailSendResult,
} from "../../../infrastructure/outbox/email-sender.js";
import { EmailTemplateRenderer } from "../../../infrastructure/outbox/email-templates.js";
import {
  AUTH_PASSWORD_RESET_REQUESTED_EVENT,
  COHORT_REGISTRATION_NOTIFICATION_EVENT,
  COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
  SUBSCRIPTION_STATUS_CHANGED_EVENT,
  TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
} from "../../../infrastructure/outbox/outbox-events.js";
import {
  OutboxRelay,
  PrismaOutboxEventStore,
} from "../../../infrastructure/outbox/outbox-relay.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";

/**
 * Slice 7 Step 0 (F-72/F-73) against real PostgreSQL: in-app +
 * dispatch-ledger persistence in the relay's claim transaction,
 * exactly-one under concurrent relays, credential events never
 * reaching the in-app channel or the ledger payload, unresolvable
 * recipients staying email-only, and notification failure never
 * rolling back the academic transaction that produced the event
 * (FR-247/FR-254, NFR-DOM).
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_admin_password";
const POSTGRES_DB = "clario";
const OUTBOX_KEY = "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=";
const silentLogger = pino({ level: "silent" });

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let institutionId: string;
let userId: string;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

class RecordingSender implements EmailSender {
  readonly messages: EmailMessage[] = [];
  failuresRemaining = 0;
  delayMs = 0;

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("email provider unreachable");
    }
    this.messages.push(message);
    return { providerMessageId: "provider-msg-123" };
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

async function insertEvent(
  eventType: string,
  payload: Record<string, unknown>,
  aggregateId: string = userId,
): Promise<string> {
  const result = await sql.query<{ id: string }>(
    `INSERT INTO transactional_outbox_events
       (institution_id, event_type, aggregate_type, aggregate_id, payload_jsonb)
     VALUES ($1, $2, 'test', $3, $4::jsonb)
     RETURNING id`,
    [institutionId, eventType, aggregateId, JSON.stringify(payload)],
  );
  return firstRow(result.rows).id;
}

function slice4Base(email = "ada.admin@example.edu") {
  return {
    institution_id: institutionId,
    institution_name: "Example University",
    email,
    full_name: "Ada Admin",
    programme_name: "B.Sc. Computer Science",
    programme_code: "CSC",
    academic_session_label: "2026/2027",
  };
}

async function dispatchRows(eventId: string) {
  const result = await sql.query<{
    channel: string;
    status: string;
    attempt_count: number;
    provider_message_id: string | null;
    last_error_message: string | null;
    idempotency_key: string;
    recipient_user_id: string;
    payload_jsonb: Record<string, unknown>;
  }>(
    `SELECT channel, status, attempt_count, provider_message_id,
            last_error_message, idempotency_key, recipient_user_id,
            payload_jsonb
       FROM notification_dispatch_jobs
      WHERE source_event_id = $1
      ORDER BY channel::text`,
    [eventId],
  );
  return result.rows;
}

async function inAppRows() {
  const result = await sql.query<{
    recipient_user_id: string;
    institution_id: string | null;
    event_type_code: string;
    title: string;
    body: string;
    target_deep_link: string;
    is_read: boolean;
  }>(
    `SELECT recipient_user_id, institution_id, event_type_code, title,
            body, target_deep_link, is_read
       FROM in_app_notifications
      ORDER BY created_at`,
  );
  return result.rows;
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
  for (const migration of migrations) {
    const statement = await readFile(
      join(MIGRATIONS_DIR, migration, "migration.sql"),
      "utf8",
    );
    await sql.query(statement);
  }

  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ('Example University', 'EXUNI', 'Contact', 'contact@example.edu', 'ACTIVE')
     RETURNING id`,
  );
  institutionId = firstRow(institution.rows).id;

  const user = await sql.query<{ id: string }>(
    `INSERT INTO users (institution_id, full_name, email, institutional_id_number, account_status, mfa_required, mfa_enrolled)
     VALUES ($1, 'Ada Admin', 'ada.admin@example.edu', 'EXUNI/STAFF/0001', 'ACTIVE', true, true)
     RETURNING id`,
    [institutionId],
  );
  userId = firstRow(user.rows).id;

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

beforeEach(async () => {
  await sql.query(`DELETE FROM notification_dispatch_jobs`);
  await sql.query(`DELETE FROM in_app_notifications`);
  await sql.query(`DELETE FROM transactional_outbox_events`);
});

describe("F-72/F-73 notification dispatch (Slice 7 Step 0)", () => {
  it("creates one in-app row and per-channel dispatch rows in the claim transaction", async () => {
    const eventId = await insertEvent(
      COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
      {
        institution_id: institutionId,
        institution_name: "Example University",
        // Case differs from the stored address: CITEXT resolution.
        email: "ADA.ADMIN@example.edu",
        full_name: "Ada Admin",
        programme_name: "B.Sc. Computer Science",
        programme_code: "CSC",
        academic_session_label: "2026/2027",
      },
    );
    const sender = new RecordingSender();
    const relay = makeRelay(sender);

    const result = await relay.dispatchPending();
    expect(result).toMatchObject({ dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);

    const inApp = await inAppRows();
    expect(inApp).toHaveLength(1);
    expect(inApp[0]?.recipient_user_id).toBe(userId);
    expect(inApp[0]?.institution_id).toBe(institutionId);
    expect(inApp[0]?.event_type_code).toBe(
      COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
    );
    expect(inApp[0]?.title).toBe("Coordinator appointment — CSC (2026/2027)");
    expect(inApp[0]?.body).toContain("B.Sc. Computer Science");
    expect(inApp[0]?.body).not.toContain("Open Clario:");
    expect(inApp[0]?.target_deep_link).toBe("/coordinator");
    expect(inApp[0]?.is_read).toBe(false);

    const rows = await dispatchRows(eventId);
    expect(rows.map((row) => row.channel)).toEqual(["EMAIL", "IN_APP"]);
    for (const row of rows) {
      expect(row.status).toBe("DELIVERED");
      expect(row.attempt_count).toBe(1);
      expect(row.recipient_user_id).toBe(userId);
      expect(row.idempotency_key).toBe(`${eventId}:${userId}:${row.channel}`);
    }
    expect(rows[0]?.provider_message_id).toBe("provider-msg-123");

    const outbox = await sql.query<{ processed: boolean; payload_jsonb: unknown }>(
      `SELECT processed, payload_jsonb FROM transactional_outbox_events WHERE id = $1`,
      [eventId],
    );
    expect(firstRow(outbox.rows).processed).toBe(true);
    expect(firstRow(outbox.rows).payload_jsonb).toEqual({
      purged: true,
      event_type: COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
    });

    // Replay: nothing is created twice.
    const replay = await makeRelay(sender).dispatchPending();
    expect(replay.dispatched).toBe(0);
    expect(sender.messages).toHaveLength(1);
    expect(await inAppRows()).toHaveLength(1);
    expect(await dispatchRows(eventId)).toHaveLength(2);
  });

  it("concurrent relays dispatch exactly once across both channels", async () => {
    const eventId = await insertEvent(
      TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
      {
        ...slice4Base(),
        project_id: "33333333-3333-4333-8333-333333333333",
        decision: "APPROVE",
        deep_link_path: "/student/project/topic",
      },
    );
    const sender = new RecordingSender();
    sender.delayMs = 200;

    const [first, second] = await Promise.all([
      makeRelay(sender).dispatchPending(),
      makeRelay(sender).dispatchPending(),
    ]);

    expect(first.dispatched + second.dispatched).toBe(1);
    expect(sender.messages).toHaveLength(1);
    const inApp = await inAppRows();
    expect(inApp).toHaveLength(1);
    expect(inApp[0]?.target_deep_link).toBe("/student/project/topic");
    expect(await dispatchRows(eventId)).toHaveLength(2);
  });

  it("credential events never reach the in-app channel or the ledger payload", async () => {
    const cipher = new PayloadCipher(OUTBOX_KEY);
    const rawToken = "SEEDED-RAW-SINGLE-USE-TOKEN";
    const encrypted = cipher.encrypt(
      rawToken,
      `${userId}|${AUTH_PASSWORD_RESET_REQUESTED_EVENT}`,
    );
    const eventId = await insertEvent(AUTH_PASSWORD_RESET_REQUESTED_EVENT, {
      email: "ada.admin@example.edu",
      full_name: "Ada Admin",
      token_encrypted: encrypted,
      expires_at_utc: new Date(Date.now() + 30 * 60_000).toISOString(),
    });
    const sender = new RecordingSender();

    const result = await makeRelay(sender).dispatchPending();
    expect(result).toMatchObject({ dispatched: 1, failed: 0 });
    // The token travels in the email only.
    expect(sender.messages[0]?.text).toContain(rawToken);

    expect(await inAppRows()).toHaveLength(0);
    const rows = await dispatchRows(eventId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.channel).toBe("EMAIL");
    expect(rows[0]?.payload_jsonb).toEqual({ to: "ada.admin@example.edu" });
    expect(JSON.stringify(rows)).not.toContain(rawToken);
    expect(JSON.stringify(rows)).not.toContain(encrypted);
  });

  it("unresolvable recipients stay email-only with no ledger or in-app row", async () => {
    const eventId = await insertEvent(SUBSCRIPTION_STATUS_CHANGED_EVENT, {
      institution_id: institutionId,
      institution_name: "Example University",
      email: "billing@nowhere.example.edu",
      billing_legal_name: "Example University",
      previous_status: "ACTIVE",
      new_status: "GRACE_PERIOD",
      plan_name: "Annual 5000",
      current_period_end_utc: null,
      grace_period_end_utc: null,
    });
    const sender = new RecordingSender();

    const result = await makeRelay(sender).dispatchPending();

    expect(result).toMatchObject({ dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);
    expect(sender.messages[0]?.to).toBe("billing@nowhere.example.edu");
    expect(await inAppRows()).toHaveLength(0);
    // recipient_user_id is NOT NULL: no user, no ledger row (zero schema).
    expect(await dispatchRows(eventId)).toHaveLength(0);
  });

  it("notification failure never rolls back the academic transaction; failure is ledgered and retry delivers once", async () => {
    // Producer transaction: an academic write plus its outbox event,
    // committed together exactly as real producers do.
    await sql.query("BEGIN");
    const faculty = await sql.query<{ id: string }>(
      `INSERT INTO faculties (institution_id, name, code)
       VALUES ($1, 'Faculty of Science', 'SCI') RETURNING id`,
      [institutionId],
    );
    const facultyId = firstRow(faculty.rows).id;
    const eventId = await insertEvent(
      COHORT_REGISTRATION_NOTIFICATION_EVENT,
      { ...slice4Base(), matriculation_number: "CSC/2026/001" },
    );
    await sql.query("COMMIT");

    const sender = new RecordingSender();
    sender.failuresRemaining = 1;
    let now = 0;
    const relay = makeRelay(sender, () => now);

    const failed = await relay.dispatchPending();
    expect(failed).toMatchObject({ dispatched: 0, failed: 1 });

    // The academic write survives the notification failure.
    const facultyAfter = await sql.query(
      `SELECT id FROM faculties WHERE id = $1`,
      [facultyId],
    );
    expect(facultyAfter.rows).toHaveLength(1);
    const outbox = await sql.query<{ processed: boolean }>(
      `SELECT processed FROM transactional_outbox_events WHERE id = $1`,
      [eventId],
    );
    expect(firstRow(outbox.rows).processed).toBe(false);
    expect(await inAppRows()).toHaveLength(0);

    // The failed attempt is ledgered; the in-app channel is untouched.
    const failedRows = await dispatchRows(eventId);
    expect(failedRows).toHaveLength(1);
    expect(failedRows[0]?.channel).toBe("EMAIL");
    expect(failedRows[0]?.status).toBe("RETRY_SCHEDULED");
    expect(failedRows[0]?.attempt_count).toBe(1);
    expect(failedRows[0]?.last_error_message).toContain(
      "email provider unreachable",
    );

    now = 1_001;
    const retried = await relay.dispatchPending();
    expect(retried).toMatchObject({ dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);
    expect(await inAppRows()).toHaveLength(1);
    const rows = await dispatchRows(eventId);
    expect(rows.map((row) => row.channel)).toEqual(["EMAIL", "IN_APP"]);
    expect(rows[0]?.status).toBe("DELIVERED");
    expect(rows[0]?.attempt_count).toBe(2);
    expect(rows[0]?.provider_message_id).toBe("provider-msg-123");
    expect(rows[0]?.last_error_message).toBeNull();
    expect(rows[1]?.attempt_count).toBe(1);

    await sql.query(`DELETE FROM faculties WHERE id = $1`, [facultyId]);
  });
});
