import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { RoleCode, TenantStatus } from "@clario/shared-contracts";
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
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import {
  hashSingleUseToken,
} from "../../../modules/auth/auth.token.js";
import {
  InstitutionService,
  INSTITUTION_ONBOARDING_EVENT_TYPE,
  INSTITUTION_EXPORT_EVENT_TYPE,
} from "../../../modules/platform/institution.service.js";
import type { PlatformActor } from "../../../modules/platform/platform.types.js";
import { createInstitutionBodySchema } from "../../../modules/platform/schemas/institution.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "Clario_Dev_DB_2026_StrongPassword";
const POSTGRES_DB = "clario";

const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");
const ZERO_HASH = "0".repeat(64);

const platformAdminContext: TenantContext = {
  institutionId: null,
  isPlatformAdmin: true,
  activeRole: RoleCode.PLATFORM_ADMIN,
  coordinatorAppointmentId: null,
};

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: InstitutionService;
let cipher: PayloadCipher;
let actorUserId: string;
let actor: PlatformActor;
let runInTenantTransaction: typeof withTenantTransaction;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

function createBody(unique: string): ReturnType<typeof createInstitutionBodySchema.parse> {
  return createInstitutionBodySchema.parse({
    name: `Test University ${unique}`,
    code_slug: `TU${unique}`.slice(0, 12),
    primary_contact_name: "Prof. Test Contact",
    primary_contact_email: `contact-${unique.toLowerCase()}@example.edu`,
  });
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
     VALUES (TRUE, TRUE, 'Platform Test Actor', 'platform-actor@clario.test', 'ACTIVE')
     RETURNING id`,
  );
  actorUserId = firstRow(actorRows.rows).id;
  actor = {
    userId: actorUserId,
    activeRole: RoleCode.PLATFORM_ADMIN,
    ip: "203.0.113.7",
  };

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  cipher = new PayloadCipher(TEST_CIPHER_KEY);

  const runInTenantTransactionImpl: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) =>
    withTenantTransaction(context, handler, { client: db, ...options });

  runInTenantTransaction = runInTenantTransactionImpl;

  service = new InstitutionService({
    dependencies: {
      prisma: db,
      runInTenantTransaction,
      runInInstitutionScopeTransaction: (institutionId, handler) =>
        withInstitutionScopeTransaction(institutionId, handler, {
          client: db,
        }),
      auditWriter: { appendAuditRecord },
      payloadCipher: cipher,
      sessionStore: { delete: async () => undefined },
    },
  });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("InstitutionService.createInstitution (FR-001, FR-002, AC-F01-01)", () => {
  it("provisions tenant, invited admin, role, outbox and audit atomically", async () => {
    const body = createBody("HAPPY");
    const result = await service.createInstitution({
      body,
      actor,
      tenantContext: platformAdminContext,
    });

    expect(result).toMatchObject({
      name: body.name,
      code_slug: body.code_slug,
      account_status: TenantStatus.PENDING_ACTIVATION,
      subscription_status: null,
      max_user_capacity: null,
      active_user_count: 0,
    });
    expect(result.created_at_utc).toMatch(/Z$/);

    const institution = firstRow(
      (
        await sql.query<{ id: string }>(
          `SELECT id FROM institutions WHERE code_slug = $1`,
          [body.code_slug],
        )
      ).rows,
    );

    const user = firstRow(
      (
        await sql.query<{
          id: string;
          account_status: string;
          invitation_token_hash: string;
          invitation_expires_at: Date;
          is_platform_admin: boolean;
          institution_id: string;
        }>(
          `SELECT id, account_status, invitation_token_hash, invitation_expires_at,
                  is_platform_admin, institution_id
           FROM users WHERE institution_id = $1`,
          [institution.id],
        )
      ).rows,
    );
    expect(user.account_status).toBe("INVITED");
    expect(user.is_platform_admin).toBe(false);
    expect(user.invitation_token_hash).toMatch(/^[0-9a-f]{64}$/);
    const ttlMs =
      new Date(user.invitation_expires_at).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(71 * 60 * 60 * 1000);
    expect(ttlMs).toBeLessThan(73 * 60 * 60 * 1000);

    const role = firstRow(
      (
        await sql.query<{ role_code: string; assigned_by_user_id: string }>(
          `SELECT role_code, assigned_by_user_id FROM user_role_assignments WHERE institution_id = $1`,
          [institution.id],
        )
      ).rows,
    );
    expect(role.role_code).toBe("INSTITUTIONAL_ADMIN");
    expect(role.assigned_by_user_id).toBe(actorUserId);

    const outbox = firstRow(
      (
        await sql.query<{
          event_type: string;
          aggregate_id: string;
          payload_jsonb: {
            token_encrypted: string;
            expires_at_utc: string;
            email: string;
          };
        }>(
          `SELECT event_type, aggregate_id, payload_jsonb
           FROM transactional_outbox_events WHERE institution_id = $1`,
          [institution.id],
        )
      ).rows,
    );
    expect(outbox.event_type).toBe(INSTITUTION_ONBOARDING_EVENT_TYPE);
    expect(outbox.aggregate_id).toBe(user.id);

    // The stored digest is the hash of the token sealed in the outbox; the
    // ciphertext decrypts only under the user+event AAD (single-use credential).
    const sealedToken = cipher.decrypt(
      outbox.payload_jsonb.token_encrypted,
      `${user.id}|${INSTITUTION_ONBOARDING_EVENT_TYPE}`,
    );
    expect(hashSingleUseToken(sealedToken)).toBe(user.invitation_token_hash);

    const audit = firstRow(
      (
        await sql.query<{
          action_code: string;
          outcome: string;
          actor_user_id: string;
          row_integrity_hash: string;
          previous_row_hash: string;
        }>(
          `SELECT action_code, outcome, actor_user_id, row_integrity_hash, previous_row_hash
           FROM audit_logs WHERE target_entity_id = $1`,
          [institution.id],
        )
      ).rows,
    );
    expect(audit.action_code).toBe("INSTITUTION_CREATED");
    expect(audit.outcome).toBe("SUCCESS");
    expect(audit.actor_user_id).toBe(actorUserId);
    expect(audit.previous_row_hash).toBe(ZERO_HASH);
    expect(audit.row_integrity_hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a duplicate code case-insensitively", async () => {
    const body = createBody("DUPCODE");
    await service.createInstitution({
      body,
      actor,
      tenantContext: platformAdminContext,
    });

    const duplicate = createBody("DUPCODE2");
    let caught: unknown;
    try {
      await service.createInstitution({
        body: {
          ...duplicate,
          code_slug: body.code_slug.toLowerCase(),
        },
        actor,
        tenantContext: platformAdminContext,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AppError);
    const appError = caught as AppError;
    expect(appError.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(appError.status).toBe(400);
    expect(appError.fieldErrors?.map((fieldError) => fieldError.field)).toContain(
      "code_slug",
    );
  });

  it("rejects a duplicate name case-insensitively", async () => {
    const body = createBody("DUPNAME");
    await service.createInstitution({
      body,
      actor,
      tenantContext: platformAdminContext,
    });

    const duplicate = createBody("DUPNAME2");
    let caught: unknown;
    try {
      await service.createInstitution({
        body: {
          ...duplicate,
          name: body.name.toLowerCase(),
        },
        actor,
        tenantContext: platformAdminContext,
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(AppError);
    const appError = caught as AppError;
    expect(appError.code).toBe(ERROR_CODES.VALIDATION_ERROR);
    expect(appError.fieldErrors?.map((fieldError) => fieldError.field)).toContain(
      "name",
    );
  });

  it("rolls back every write when a later step fails", async () => {
    const body = createBody("ROLLBACK");

    // Fail at the final provisioning step (the audit write) so the tenant,
    // invited user, role assignment and outbox event must all be undone.
    const failingService = new InstitutionService({
      dependencies: {
        prisma: db,
        runInTenantTransaction,
        runInInstitutionScopeTransaction: (institutionId, handler) =>
          withInstitutionScopeTransaction(institutionId, handler, {
            client: db,
          }),
        auditWriter: {
          appendAuditRecord: () => {
            throw new Error("simulated audit failure");
          },
        },
        payloadCipher: cipher,
        sessionStore: { delete: async () => undefined },
      },
    });

    await expect(
      failingService.createInstitution({
        body,
        actor,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toThrow("simulated audit failure");

    const institutions = await sql.query(
      `SELECT 1 FROM institutions WHERE code_slug = $1`,
      [body.code_slug],
    );
    expect(institutions.rows.length).toBe(0);

    const users = await sql.query(
      `SELECT 1 FROM users WHERE email = $1`,
      [body.primary_contact_email],
    );
    expect(users.rows.length).toBe(0);

    const outbox = await sql.query(
      `SELECT 1 FROM transactional_outbox_events o
       JOIN institutions i ON i.id = o.institution_id
       WHERE i.name = $1`,
      [body.name],
    );
    expect(outbox.rows.length).toBe(0);
  });
});

describe("InstitutionService directory, detail, update, status and export (FR-003, FR-005, FR-006, FR-023)", () => {
  const UNKNOWN_ID = "00000000-0000-4000-8000-000000000000";

  async function createTenant(
    unique: string,
    overrides: Partial<ReturnType<typeof createBody>> = {},
  ) {
    const body = { ...createBody(unique), ...overrides };
    const wire = await service.createInstitution({
      body,
      actor,
      tenantContext: platformAdminContext,
    });
    return { body, wire };
  }

  it("lists with search, status filter, active-user counts and cursor pagination", async () => {
    const a = await createTenant("PAGE1A");
    await createTenant("PAGE1B");
    await createTenant("PAGE1C");

    // Give PAGE1A one ACTIVE user so the directory count is non-zero.
    await sql.query(
      `INSERT INTO users
         (institution_id, is_platform_admin, full_name, email, institutional_id_number, account_status)
       VALUES ($1, false, 'Active Page User', 'active-page1a@example.edu', 'TUPAGE1A/STU/0001', 'ACTIVE')`,
      [a.wire.id],
    );

    const page1 = await service.listInstitutions({
      query: { limit: 2, search: "TUPAGE1" },
    });
    expect(page1.items).toHaveLength(2);
    expect(page1.has_more).toBe(true);
    expect(page1.next_cursor).not.toBeNull();

    const page2 = await service.listInstitutions({
      query: {
        limit: 2,
        search: "TUPAGE1",
        cursor: page1.next_cursor ?? undefined,
      },
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.has_more).toBe(false);
    expect(page2.next_cursor).toBeNull();

    const all = [...page1.items, ...page2.items];
    expect(new Set(all.map((item) => item.code_slug))).toEqual(
      new Set(["TUPAGE1A", "TUPAGE1B", "TUPAGE1C"]),
    );
    const listedA = all.find((item) => item.id === a.wire.id);
    expect(listedA?.active_user_count).toBe(1);
    // D4: honest nulls, no fabricated subscription data.
    expect(listedA?.subscription_status).toBeNull();
    expect(listedA?.max_user_capacity).toBeNull();

    const filtered = await service.listInstitutions({
      query: {
        limit: 10,
        search: "TUPAGE1",
        status: TenantStatus.PENDING_ACTIVATION,
      },
    });
    expect(filtered.items).toHaveLength(3);
  });

  it("returns metadata-only detail with aggregate structure counts", async () => {
    const { wire } = await createTenant("DETAIL1", {
      initial_status: TenantStatus.ACTIVE,
    });

    const detail = await service.getInstitution({
      institutionId: wire.id,
      tenantContext: platformAdminContext,
    });

    expect(detail).toMatchObject({
      id: wire.id,
      name: wire.name,
      code_slug: wire.code_slug,
      account_status: TenantStatus.ACTIVE,
      subscription: null,
      status_change_reason: null,
      termination_initiated_at_utc: null,
      structure: {
        faculty_count: 0,
        department_count: 0,
        programme_count: 0,
      },
    });
    expect(detail.updated_at_utc).toMatch(/Z$/);

    await expect(
      service.getInstitution({
        institutionId: UNKNOWN_ID,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.RESOURCE_NOT_FOUND,
      status: 404,
    });
  });

  it("updates metadata, rejects a duplicate name and audits before/after", async () => {
    const { wire } = await createTenant("UPD1");
    const newName = "Renamed University UPD1";

    const updated = await service.updateInstitution({
      institutionId: wire.id,
      body: {
        name: newName,
        primary_contact_phone: "+2348000000000",
      },
      actor,
      tenantContext: platformAdminContext,
    });
    expect(updated.name).toBe(newName);
    expect(updated.primary_contact_phone).toBe("+2348000000000");

    const audit = firstRow(
      (
        await sql.query<{
          previous_state_jsonb: { name: string };
          resulting_state_jsonb: { name: string };
        }>(
          `SELECT previous_state_jsonb, resulting_state_jsonb
           FROM audit_logs
           WHERE target_entity_id = $1 AND action_code = 'INSTITUTION_METADATA_UPDATED'`,
          [wire.id],
        )
      ).rows,
    );
    expect(audit.previous_state_jsonb.name).toBe(wire.name);
    expect(audit.resulting_state_jsonb.name).toBe(newName);

    const other = await createTenant("UPD2");
    await expect(
      service.updateInstitution({
        institutionId: other.wire.id,
        body: { name: newName.toLowerCase() },
        actor,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.VALIDATION_ERROR,
      status: 400,
    });

    await expect(
      service.updateInstitution({
        institutionId: UNKNOWN_ID,
        body: { name: "Whatever" },
        actor,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.RESOURCE_NOT_FOUND });
  });

  it("transitions status, revokes sessions on suspension and stamps termination", async () => {
    const { wire } = await createTenant("STATUS1", {
      initial_status: TenantStatus.ACTIVE,
    });

    const invited = firstRow(
      (
        await sql.query<{ id: string }>(
          `SELECT id FROM users WHERE institution_id = $1`,
          [wire.id],
        )
      ).rows,
    );
    await sql.query(
      `INSERT INTO user_sessions (user_id, institution_id, active_role, expires_at)
       VALUES ($1, $2, 'INSTITUTIONAL_ADMIN', NOW() + INTERVAL '1 hour')`,
      [invited.id, wire.id],
    );

    const suspended = await service.changeInstitutionStatus({
      institutionId: wire.id,
      body: {
        target_status: TenantStatus.SUSPENDED,
        reason: "Non-payment for two consecutive terms.",
      },
      actor,
      tenantContext: platformAdminContext,
    });
    expect(suspended.account_status).toBe(TenantStatus.SUSPENDED);

    const session = firstRow(
      (
        await sql.query<{ is_revoked: boolean; revoked_reason: string }>(
          `SELECT is_revoked, revoked_reason FROM user_sessions WHERE institution_id = $1`,
          [wire.id],
        )
      ).rows,
    );
    expect(session.is_revoked).toBe(true);
    expect(session.revoked_reason).toBe("TENANT_SUSPENDED");

    const statusAudit = firstRow(
      (
        await sql.query<{
          previous_state_jsonb: { account_status: string };
          resulting_state_jsonb: { account_status: string };
        }>(
          `SELECT previous_state_jsonb, resulting_state_jsonb
           FROM audit_logs
           WHERE target_entity_id = $1 AND action_code = 'INSTITUTION_STATUS_CHANGED'`,
          [wire.id],
        )
      ).rows,
    );
    expect(statusAudit.previous_state_jsonb.account_status).toBe(
      TenantStatus.ACTIVE,
    );
    expect(statusAudit.resulting_state_jsonb.account_status).toBe(
      TenantStatus.SUSPENDED,
    );

    // Same-status no-op is rejected.
    await expect(
      service.changeInstitutionStatus({
        institutionId: wire.id,
        body: {
          target_status: TenantStatus.SUSPENDED,
          reason: "Non-payment for two consecutive terms.",
        },
        actor,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({
      code: ERROR_CODES.VALIDATION_ERROR,
      status: 400,
    });

    await service.changeInstitutionStatus({
      institutionId: wire.id,
      body: { target_status: TenantStatus.ACTIVE },
      actor,
      tenantContext: platformAdminContext,
    });

    const terminating = await service.changeInstitutionStatus({
      institutionId: wire.id,
      body: {
        target_status: TenantStatus.PENDING_TERMINATION,
        reason: "Institution requested offboarding.",
      },
      actor,
      tenantContext: platformAdminContext,
    });
    expect(terminating.account_status).toBe(TenantStatus.PENDING_TERMINATION);

    const stamped = firstRow(
      (
        await sql.query<{ termination_initiated_at: Date | null }>(
          `SELECT termination_initiated_at FROM institutions WHERE id = $1`,
          [wire.id],
        )
      ).rows,
    );
    expect(stamped.termination_initiated_at).not.toBeNull();

    const rescinded = await service.changeInstitutionStatus({
      institutionId: wire.id,
      body: { target_status: TenantStatus.ACTIVE },
      actor,
      tenantContext: platformAdminContext,
    });
    expect(rescinded.account_status).toBe(TenantStatus.ACTIVE);

    const cleared = firstRow(
      (
        await sql.query<{ termination_initiated_at: Date | null }>(
          `SELECT termination_initiated_at FROM institutions WHERE id = $1`,
          [wire.id],
        )
      ).rows,
    );
    expect(cleared.termination_initiated_at).toBeNull();

    await expect(
      service.changeInstitutionStatus({
        institutionId: UNKNOWN_ID,
        body: { target_status: TenantStatus.ACTIVE },
        actor,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.RESOURCE_NOT_FOUND });
  });

  it("queues an archive export through the outbox and audits the justification", async () => {
    const { wire } = await createTenant("EXPORT1", {
      initial_status: TenantStatus.ACTIVE,
    });

    const result = await service.initiateArchiveExport({
      institutionId: wire.id,
      body: {
        support_request_reference: "SUP-12345",
        justification: "Institution requested a full portability export.",
      },
      actor,
      tenantContext: platformAdminContext,
    });

    expect(result.export_request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    expect(result.expires_at_utc).toMatch(/Z$/);

    const event = firstRow(
      (
        await sql.query<{
          event_type: string;
          aggregate_type: string;
          payload_jsonb: {
            support_request_reference: string;
            justification: string;
          };
        }>(
          `SELECT event_type, aggregate_type, payload_jsonb
           FROM transactional_outbox_events WHERE id = $1`,
          [result.export_request_id],
        )
      ).rows,
    );
    expect(event.event_type).toBe(INSTITUTION_EXPORT_EVENT_TYPE);
    expect(event.aggregate_type).toBe("institution");
    expect(event.payload_jsonb.support_request_reference).toBe("SUP-12345");
    expect(event.payload_jsonb.justification).toBe(
      "Institution requested a full portability export.",
    );

    const audit = firstRow(
      (
        await sql.query<{ justification_reason: string }>(
          `SELECT justification_reason FROM audit_logs
           WHERE target_entity_id = $1
             AND action_code = 'INSTITUTION_ARCHIVE_EXPORT_REQUESTED'`,
          [wire.id],
        )
      ).rows,
    );
    expect(audit.justification_reason).toBe(
      "Institution requested a full portability export.",
    );

    await expect(
      service.initiateArchiveExport({
        institutionId: UNKNOWN_ID,
        body: {
          support_request_reference: "SUP-99999",
          justification: "Unknown institution export attempt.",
        },
        actor,
        tenantContext: platformAdminContext,
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.RESOURCE_NOT_FOUND });
  });
});
