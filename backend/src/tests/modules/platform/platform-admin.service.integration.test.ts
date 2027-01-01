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

import { AppError } from "../../../errors/app-error.js";
import { PrismaClient } from "../../../generated/prisma/client.js";
import { appendAuditRecord } from "../../../infrastructure/audit/audit-writer.js";
import {
  withInstitutionScopeTransaction,
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import {
  PlatformAdminService,
  PLATFORM_ADMIN_INVITATION_EVENT_TYPE,
} from "../../../modules/platform/platform-admin.service.js";
import type { PlatformActor } from "../../../modules/platform/platform.types.js";
import { invitePlatformAdminBodySchema } from "../../../modules/platform/schemas/platform-admin.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";

const TEST_CIPHER_KEY = Buffer.alloc(32, 9).toString("base64");

const platformAdminContext: TenantContext = {
  institutionId: null,
  isPlatformAdmin: true,
  activeRole: RoleCode.PLATFORM_ADMIN,
  coordinatorAppointmentId: null,
};

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: PlatformAdminService;
let deletedSessionIds: string[];

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

async function insertPlatformAdmin(
  email: string,
  status: "INVITED" | "ACTIVE" | "DEACTIVATED",
): Promise<string> {
  const rows = await sql.query<{ id: string }>(
    `INSERT INTO users (is_platform_admin, mfa_required, full_name, email, account_status)
     VALUES (TRUE, TRUE, 'Seed Admin', $1, $2) RETURNING id`,
    [email, status],
  );
  return firstRow(rows.rows).id;
}

function actorFor(userId: string): PlatformActor {
  return { userId, activeRole: RoleCode.PLATFORM_ADMIN, ip: "203.0.113.9" };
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

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  deletedSessionIds = [];

  const runInTenantTransaction: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) => withTenantTransaction(context, handler, { client: db, ...options });

  service = new PlatformAdminService({
    dependencies: {
      prisma: db,
      runInTenantTransaction,
      runInInstitutionScopeTransaction: (institutionId, handler) =>
        withInstitutionScopeTransaction(institutionId, handler, {
          client: db,
        }),
      auditWriter: { appendAuditRecord },
      payloadCipher: new PayloadCipher(TEST_CIPHER_KEY),
      sessionStore: {
        delete: async (sessionId: string) => {
          deletedSessionIds.push(sessionId);
        },
      },
    },
  });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("PlatformAdminService.bootstrapPlatformAdmin (FR-018)", () => {
  it("creates the first admin INVITED with outbox invitation and audit", async () => {
    const result = await service.bootstrapPlatformAdmin({
      fullName: "First Admin",
      email: "first@clario.test",
    });

    expect(result.status).toBe("created");
    expect(result.admin).toMatchObject({
      full_name: "First Admin",
      email: "first@clario.test",
      account_status: "INVITED",
      mfa_required: true,
      mfa_status: "PENDING",
    });

    const user = firstRow(
      (
        await sql.query<{
          is_platform_admin: boolean;
          institution_id: string | null;
          invitation_token_hash: string;
        }>(
          `SELECT is_platform_admin, institution_id, invitation_token_hash
           FROM users WHERE email = 'first@clario.test'`,
        )
      ).rows,
    );
    expect(user.is_platform_admin).toBe(true);
    expect(user.institution_id).toBeNull();
    expect(user.invitation_token_hash).toMatch(/^[0-9a-f]{64}$/);

    const outbox = firstRow(
      (
        await sql.query<{
          event_type: string;
          institution_id: string | null;
          payload_jsonb: { invitation_kind: string; token_encrypted: string };
        }>(
          `SELECT event_type, institution_id, payload_jsonb
           FROM transactional_outbox_events WHERE aggregate_id = $1`,
          [result.admin?.id],
        )
      ).rows,
    );
    expect(outbox.event_type).toBe(PLATFORM_ADMIN_INVITATION_EVENT_TYPE);
    expect(outbox.institution_id).toBeNull();
    expect(outbox.payload_jsonb.invitation_kind).toBe("BOOTSTRAP");
    expect(outbox.payload_jsonb.token_encrypted).not.toContain(
      user.invitation_token_hash,
    );

    const audit = firstRow(
      (
        await sql.query<{ action_code: string; actor_role: string }>(
          `SELECT action_code, actor_role FROM audit_logs
           WHERE target_entity_id = $1`,
          [result.admin?.id],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("PLATFORM_ADMIN_BOOTSTRAPPED");
    expect(audit.actor_role).toBe("SYSTEM");
  });

  it("refuses a second bootstrap while an INVITED admin exists", async () => {
    const result = await service.bootstrapPlatformAdmin({
      fullName: "Second Bootstrap",
      email: "second-bootstrap@clario.test",
    });

    expect(result).toEqual({ status: "already_exists", admin: null });
    const count = firstRow(
      (
        await sql.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM users
           WHERE email = 'second-bootstrap@clario.test'`,
        )
      ).rows,
    );
    expect(count.count).toBe("0");
  });
});

describe("PlatformAdminService.invitePlatformAdmin (FR-018, AC-F05-01)", () => {
  it("invites a new admin with audit + outbox in one transaction", async () => {
    const actorId = await insertPlatformAdmin(
      "inviter@clario.test",
      "ACTIVE",
    );

    const admin = await service.invitePlatformAdmin({
      body: invitePlatformAdminBodySchema.parse({
        full_name: "Invited Admin",
        email: "invited@clario.test",
      }),
      actor: actorFor(actorId),
      tenantContext: platformAdminContext,
    });

    expect(admin).toMatchObject({
      email: "invited@clario.test",
      account_status: "INVITED",
      mfa_required: true,
      mfa_status: "PENDING",
    });

    const audit = firstRow(
      (
        await sql.query<{ action_code: string; actor_user_id: string }>(
          `SELECT action_code, actor_user_id FROM audit_logs
           WHERE target_entity_id = $1`,
          [admin.id],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("PLATFORM_ADMIN_INVITED");
    expect(audit.actor_user_id).toBe(actorId);

    const outbox = firstRow(
      (
        await sql.query<{ payload_jsonb: { invitation_kind: string } }>(
          `SELECT payload_jsonb FROM transactional_outbox_events
           WHERE aggregate_id = $1`,
          [admin.id],
        )
      ).rows,
    );
    expect(outbox.payload_jsonb.invitation_kind).toBe("INVITE");
  });

  it("rejects a duplicate platform-admin email in any casing", async () => {
    const actorId = await insertPlatformAdmin(
      "inviter-two@clario.test",
      "ACTIVE",
    );

    await expect(
      service.invitePlatformAdmin({
        body: invitePlatformAdminBodySchema.parse({
          full_name: "Duplicate Admin",
          email: "INVITED@clario.test",
        }),
        actor: actorFor(actorId),
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        { field: "email", message: "email is already in use." },
      ],
    } satisfies Partial<AppError>);
  });

  it("rejects an email already used by a tenant account", async () => {
    const actorId = await insertPlatformAdmin(
      "inviter-three@clario.test",
      "ACTIVE",
    );
    const institution = firstRow(
      (
        await sql.query<{ id: string }>(
          `INSERT INTO institutions (name, code_slug, primary_contact_name, primary_contact_email)
           VALUES ('Dup Email University', 'DUPU', 'Contact', 'contact@dupu.test')
           RETURNING id`,
        )
      ).rows,
    );
    await sql.query(
      `INSERT INTO users (institution_id, is_platform_admin, full_name, email,
                          institutional_id_number, account_status)
       VALUES ($1, FALSE, 'Tenant User', 'tenant-user@clario.test', 'DUPU/0001', 'ACTIVE')`,
      [institution.id],
    );

    await expect(
      service.invitePlatformAdmin({
        body: invitePlatformAdminBodySchema.parse({
          full_name: "Tenant Email Admin",
          email: "tenant-user@clario.test",
        }),
        actor: actorFor(actorId),
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("lists admins with MFA status", async () => {
    const result = await service.listPlatformAdmins();
    const emails = result.items.map((item) => item.email);
    expect(emails).toContain("first@clario.test");
    expect(emails).toContain("invited@clario.test");
    expect(
      result.items.every((item) => item.mfa_required === true),
    ).toBe(true);
  });
});

describe("PlatformAdminService.deactivatePlatformAdmin (FR-020/FR-021, AC-F05-02)", () => {
  it("blocks self-deactivation", async () => {
    const actorId = await insertPlatformAdmin("self@clario.test", "ACTIVE");

    await expect(
      service.deactivatePlatformAdmin({
        userId: actorId,
        actor: actorFor(actorId),
        tenantContext: platformAdminContext,
      }),
    ).rejects.toThrowError(
      "Administrators cannot deactivate their own account.",
    );
  });

  it("deactivates another admin, revoking DB and runtime sessions", async () => {
    const actorId = await insertPlatformAdmin(
      "deactivator@clario.test",
      "ACTIVE",
    );
    const targetId = await insertPlatformAdmin(
      "target@clario.test",
      "ACTIVE",
    );
    const session = firstRow(
      (
        await sql.query<{ id: string }>(
          `INSERT INTO user_sessions (user_id, active_role, expires_at)
           VALUES ($1, 'PLATFORM_ADMIN', now() + interval '1 hour')
           RETURNING id`,
          [targetId],
        )
      ).rows,
    );

    const result = await service.deactivatePlatformAdmin({
      userId: targetId,
      actor: actorFor(actorId),
      tenantContext: platformAdminContext,
    });

    expect(result.account_status).toBe("DEACTIVATED");
    const row = firstRow(
      (
        await sql.query<{ is_revoked: boolean; revoked_reason: string }>(
          `SELECT is_revoked, revoked_reason FROM user_sessions WHERE id = $1`,
          [session.id],
        )
      ).rows,
    );
    expect(row.is_revoked).toBe(true);
    expect(row.revoked_reason).toBe("PLATFORM_ADMIN_DEACTIVATED");
    expect(deletedSessionIds).toContain(session.id);

    const audit = firstRow(
      (
        await sql.query<{ action_code: string }>(
          `SELECT action_code FROM audit_logs WHERE target_entity_id = $1`,
          [targetId],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("PLATFORM_ADMIN_DEACTIVATED");
  });

  it("404s for a non-platform target and rejects double deactivation", async () => {
    const actorId = await insertPlatformAdmin(
      "deactivator-two@clario.test",
      "ACTIVE",
    );
    await expect(
      service.deactivatePlatformAdmin({
        userId: "33333333-3333-4333-8333-333333333333",
        actor: actorFor(actorId),
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    const targetId = await insertPlatformAdmin(
      "already-off@clario.test",
      "DEACTIVATED",
    );
    await expect(
      service.deactivatePlatformAdmin({
        userId: targetId,
        actor: actorFor(actorId),
        tenantContext: platformAdminContext,
      }),
    ).rejects.toThrowError("already deactivated");
  });

  it("blocks deactivating the last remaining ACTIVE admin", async () => {
    // Retire every other ACTIVE admin directly, leaving exactly one ACTIVE
    // target plus an INVITED actor (the service rule counts ACTIVE rows;
    // the PEP is what guarantees the real actor is ACTIVE + MFA-verified).
    await sql.query(
      `UPDATE users SET account_status = 'DEACTIVATED'
       WHERE is_platform_admin = TRUE AND account_status = 'ACTIVE'`,
    );
    const lastActiveId = await insertPlatformAdmin(
      "last-active@clario.test",
      "ACTIVE",
    );
    const invitedActorId = await insertPlatformAdmin(
      "invited-actor@clario.test",
      "INVITED",
    );

    await expect(
      service.deactivatePlatformAdmin({
        userId: lastActiveId,
        actor: actorFor(invitedActorId),
        tenantContext: platformAdminContext,
      }),
    ).rejects.toThrowError("last remaining active platform administrator");

    const row = firstRow(
      (
        await sql.query<{ account_status: string }>(
          `SELECT account_status FROM users WHERE id = $1`,
          [lastActiveId],
        )
      ).rows,
    );
    expect(row.account_status).toBe("ACTIVE");
  });

  it("bootstrap may run again when only DEACTIVATED admins remain", async () => {
    await sql.query(
      `UPDATE users SET account_status = 'DEACTIVATED'
       WHERE is_platform_admin = TRUE AND account_status IN ('ACTIVE', 'INVITED')`,
    );

    const result = await service.bootstrapPlatformAdmin({
      fullName: "Recovery Admin",
      email: "recovery@clario.test",
    });
    expect(result.status).toBe("created");
    expect(result.admin?.email).toBe("recovery@clario.test");
  });
});
