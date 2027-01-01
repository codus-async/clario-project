import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  GuardianConsentStatus,
  RoleCode,
  UserAccountStatus,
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
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import {
  InstitutionUserService,
  INSTITUTIONAL_USER_INVITATION_EVENT_TYPE,
  INSTITUTIONAL_USER_INVITATION_TTL_MS,
} from "../../../modules/institution/institution-user.service.js";
import type { InstitutionActor } from "../../../modules/institution/institution.types.js";
import {
  createInstitutionUserBodySchema,
  listInstitutionUsersQuerySchema,
  recoveryAssistBodySchema,
  replaceInstitutionUserRolesBodySchema,
  updateInstitutionUserBodySchema,
} from "../../../modules/institution/schemas/institution-users.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";

const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: InstitutionUserService;
let deletedSessionIds: string[];
let clearedIdentifiers: string[];

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

interface TenantScope {
  institutionId: string;
  tenantContext: TenantContext;
  actor: InstitutionActor;
}

/** Seeds an ACTIVE institution, its ACTIVE Institutional Admin + IA role. */
async function seedTenant(
  code: string,
  options: { contractedMaxUsers?: number } = {},
): Promise<TenantScope> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions (
       name, code_slug, primary_contact_name, primary_contact_email, account_status
     ) VALUES ($1, $2, 'Users Test Contact', $3, 'ACTIVE')
     RETURNING id`,
    [
      `Users Test University ${code}`,
      code.slice(0, 20),
      `users-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users (
       institution_id, institutional_id_number, full_name, email,
       account_status, mfa_required, mfa_enrolled
     ) VALUES ($1, $2, 'Users Admin', $3, 'ACTIVE', TRUE, TRUE)
     RETURNING id`,
    [institutionId, `${code}/ADMIN/0001`, `admin-${code.toLowerCase()}@example.edu`],
  );
  const actorId = firstRow(user.rows).id;
  await sql.query(
    `INSERT INTO user_role_assignments
       (institution_id, user_id, role_code, assigned_by_user_id)
     VALUES ($1, $2, 'INSTITUTIONAL_ADMIN', $2)`,
    [institutionId, actorId],
  );
  if (options.contractedMaxUsers !== undefined) {
    const plan = await sql.query<{ id: string }>(
      `INSERT INTO subscription_plans
         (plan_code, plan_name, price_kobo, billing_interval,
          billing_duration_days, max_user_capacity, status)
       VALUES ($1, $2, 1000000, 'ANNUAL', 365, $3, 'ACTIVE')
       RETURNING id`,
      [
        `PLAN-${code}`,
        `Plan ${code}`,
        Math.max(options.contractedMaxUsers, 1),
      ],
    );
    await sql.query(
      `INSERT INTO institutional_subscriptions
         (institution_id, plan_id, contracted_price_kobo, contracted_max_users,
          subscription_status, billing_legal_name, billing_email)
       VALUES ($1, $2, 1000000, $3, 'ACTIVE', $4, $5)`,
      [
        institutionId,
        firstRow(plan.rows).id,
        options.contractedMaxUsers,
        `Users Test University ${code}`,
        `billing-${code.toLowerCase()}@example.edu`,
      ],
    );
  }
  return {
    institutionId,
    tenantContext: {
      institutionId,
      isPlatformAdmin: false,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      coordinatorAppointmentId: null,
    },
    actor: {
      userId: actorId,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      ip: "203.0.113.9",
    },
  };
}

async function seedDepartment(
  scope: TenantScope,
  code: string,
  status: "ACTIVE" | "ARCHIVED" = "ACTIVE",
): Promise<string> {
  const faculty = await sql.query<{ id: string }>(
    `INSERT INTO faculties (institution_id, name, code, status)
     VALUES ($1, $2, $3, 'ACTIVE') RETURNING id`,
    [scope.institutionId, `Faculty ${code}`, `F${code}`.slice(0, 20)],
  );
  const department = await sql.query<{ id: string }>(
    `INSERT INTO departments (institution_id, faculty_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [
      scope.institutionId,
      firstRow(faculty.rows).id,
      `Department ${code}`,
      code.slice(0, 20),
      status,
    ],
  );
  return firstRow(department.rows).id;
}

let createCounter = 0;

/** Unique email/ID per call: email uniqueness is global across tenants. */
function createBody(overrides: Record<string, unknown> = {}) {
  createCounter += 1;
  return createInstitutionUserBodySchema.parse({
    full_name: "Adaeze Okafor",
    email: `adaeze.okafor+${String(createCounter)}@example.edu`,
    institutional_id_number: `STU/2027/${String(createCounter).padStart(3, "0")}`,
    initial_roles: [RoleCode.STUDENT],
    ...overrides,
  });
}

async function auditCodesFor(targetEntityId: string): Promise<string[]> {
  const rows = await sql.query<{ action_code: string }>(
    `SELECT action_code FROM audit_logs
      WHERE target_entity_id = $1 ORDER BY sequence_num ASC`,
    [targetEntityId],
  );
  return rows.rows.map((row) => row.action_code);
}

async function outboxEventsFor(aggregateId: string) {
  const rows = await sql.query<{
    event_type: string;
    institution_id: string | null;
    payload_jsonb: Record<string, unknown>;
  }>(
    `SELECT event_type, institution_id, payload_jsonb
       FROM transactional_outbox_events
      WHERE aggregate_id = $1 ORDER BY created_at ASC, id ASC`,
    [aggregateId],
  );
  return rows.rows;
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

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  deletedSessionIds = [];
  clearedIdentifiers = [];

  const runInTenantTransaction: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) => withTenantTransaction(context, handler, { client: db, ...options });

  service = new InstitutionUserService({
    dependencies: {
      prisma: db,
      runInTenantTransaction,
      auditWriter: { appendAuditRecord },
      payloadCipher: new PayloadCipher(TEST_CIPHER_KEY),
      sessionStore: {
        delete: async (sessionId: string) => {
          deletedSessionIds.push(sessionId);
        },
      },
      loginProtection: {
        recordSuccess: async (input: { identifier: string }) => {
          clearedIdentifiers.push(input.identifier);
        },
      },
      passwordResetTokenTtlMinutes: 60,
    },
  });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("create + invite (FR-038–FR-041, AC-F13-01)", () => {
  it("creates an INVITED user with role, outbox invitation and audit atomically", async () => {
    const scope = await seedTenant("CRE1");
    const departmentId = await seedDepartment(scope, "CSC1");
    const before = Date.now();

    const created = await service.createUser({
      ...scope,
      body: createBody({ primary_department_id: departmentId }),
    });

    expect(created).toMatchObject({
      institution_id: scope.institutionId,
      full_name: "Adaeze Okafor",
      account_status: UserAccountStatus.INVITED,
      roles: [RoleCode.STUDENT],
      primary_department_id: departmentId,
      primary_department_name: "Department CSC1",
      mfa_required: false,
      is_under_18: false,
      guardian_consent_status: GuardianConsentStatus.NOT_REQUIRED_ADULT,
    });
    const expiresAt = new Date(
      created.invitation_expires_at_utc ?? "",
    ).getTime();
    expect(expiresAt).toBeGreaterThanOrEqual(
      before + INSTITUTIONAL_USER_INVITATION_TTL_MS - 5_000,
    );
    expect(expiresAt).toBeLessThanOrEqual(
      Date.now() + INSTITUTIONAL_USER_INVITATION_TTL_MS + 5_000,
    );

    const row = firstRow(
      (
        await sql.query<{ invitation_token_hash: string }>(
          `SELECT invitation_token_hash FROM users WHERE id = $1`,
          [created.id],
        )
      ).rows,
    );
    expect(row.invitation_token_hash).toMatch(/^[0-9a-f]{64}$/);

    const events = await outboxEventsFor(created.id);
    expect(events).toHaveLength(1);
    expect(firstRow(events).event_type).toBe(
      INSTITUTIONAL_USER_INVITATION_EVENT_TYPE,
    );
    expect(firstRow(events).institution_id).toBe(scope.institutionId);
    expect(firstRow(events).payload_jsonb).toMatchObject({
      email: created.email,
      institution_name: "Users Test University CRE1",
      mfa_required: false,
    });
    expect(
      String(firstRow(events).payload_jsonb["token_encrypted"]),
    ).not.toContain(row.invitation_token_hash);

    expect(await auditCodesFor(created.id)).toEqual([
      "INSTITUTIONAL_USER_CREATED",
    ]);
  });

  it("marks MFA required immediately for IA/Coordinator initial roles (FR-040)", async () => {
    const scope = await seedTenant("CRE2");
    const coordinator = await service.createUser({
      ...scope,
      body: createBody({
        email: "coord@example.edu",
        institutional_id_number: "STAFF/001",
        initial_roles: [
          RoleCode.PROJECT_COORDINATOR,
          RoleCode.PROJECT_SUPERVISOR,
        ],
      }),
    });
    expect(coordinator.mfa_required).toBe(true);
    expect(coordinator.roles).toEqual([
      RoleCode.PROJECT_COORDINATOR,
      RoleCode.PROJECT_SUPERVISOR,
    ]);
    const events = await outboxEventsFor(coordinator.id);
    expect(firstRow(events).payload_jsonb["mfa_required"]).toBe(true);
  });

  it("records under-18 guardian consent without blocking creation (FR-041)", async () => {
    const scope = await seedTenant("CRE3");
    const minor = await service.createUser({
      ...scope,
      body: createBody({
        email: "minor@example.edu",
        institutional_id_number: "STU/2027/002",
        is_under_18: true,
        guardian_name: "Ngozi Okafor",
        guardian_email: "ngozi@example.com",
      }),
    });
    expect(minor).toMatchObject({
      is_under_18: true,
      guardian_name: "Ngozi Okafor",
      guardian_consent_status: GuardianConsentStatus.PENDING_VERIFICATION,
      account_status: UserAccountStatus.INVITED,
    });

    await expect(
      service.createUser({
        ...scope,
        body: createBody({
          email: "adult-guardian@example.edu",
          institutional_id_number: "STU/2027/003",
          guardian_name: "Should Not Record",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      service.createUser({
        ...scope,
        body: createBody({
          email: "minor-adult-consent@example.edu",
          institutional_id_number: "STU/2027/004",
          is_under_18: true,
          guardian_consent_status: GuardianConsentStatus.NOT_REQUIRED_ADULT,
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects duplicate email globally and institutional ID per institution", async () => {
    const a = await seedTenant("DUP1A");
    const b = await seedTenant("DUP1B");
    const first = await service.createUser({ ...a, body: createBody() });

    // Same email, another institution, any casing: rejected (global rule).
    await expect(
      service.createUser({
        ...b,
        body: createBody({
          email: first.email.toUpperCase(),
          institutional_id_number: "OTHER/001",
        }),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ field: "email" })],
    });
    // Same institutional ID inside A: rejected; inside B: allowed.
    await expect(
      service.createUser({
        ...a,
        body: createBody({
          email: "second@example.edu",
          institutional_id_number: first.institutional_id_number,
        }),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        expect.objectContaining({ field: "institutional_id_number" }),
      ],
    });
    const inB = await service.createUser({
      ...b,
      body: createBody({
        email: "adaeze.b@example.edu",
        institutional_id_number: first.institutional_id_number,
      }),
    });
    expect(inB.institutional_id_number).toBe(first.institutional_id_number);
  });

  it("rejects a department from another tenant or an archived department", async () => {
    const a = await seedTenant("DEPT1A");
    const b = await seedTenant("DEPT1B");
    const foreignDepartment = await seedDepartment(b, "CSCB");
    const archivedDepartment = await seedDepartment(a, "OLD1", "ARCHIVED");

    for (const departmentId of [foreignDepartment, archivedDepartment]) {
      await expect(
        service.createUser({
          ...a,
          body: createBody({
            email: `dept-${departmentId.slice(0, 8)}@example.edu`,
            institutional_id_number: `STU/${departmentId.slice(0, 8)}`,
            primary_department_id: departmentId,
          }),
        }),
      ).rejects.toMatchObject({
        code: "VALIDATION_ERROR",
        fieldErrors: [
          expect.objectContaining({ field: "primary_department_id" }),
        ],
      });
    }
  });
});

describe("directory (F-13 §D)", () => {
  it("searches, filters by status/role/department and paginates by cursor", async () => {
    const scope = await seedTenant("LIST1");
    const departmentId = await seedDepartment(scope, "MTH1");
    await service.createUser({
      ...scope,
      body: createBody({
        full_name: "Bola Adeyemi",
        email: "bola@example.edu",
        institutional_id_number: "STU/LIST/001",
        primary_department_id: departmentId,
      }),
    });
    await service.createUser({
      ...scope,
      body: createBody({
        full_name: "Chidi Eze",
        email: "chidi@example.edu",
        institutional_id_number: "STAFF/LIST/001",
        initial_roles: [RoleCode.PROJECT_SUPERVISOR],
      }),
    });

    const all = await service.listUsers({
      ...scope,
      query: listInstitutionUsersQuerySchema.parse({ limit: 2 }),
    });
    expect(all.items).toHaveLength(2);
    expect(all.has_more).toBe(true);
    expect(all.next_cursor).not.toBeNull();
    const rest = await service.listUsers({
      ...scope,
      query: listInstitutionUsersQuerySchema.parse({
        limit: 2,
        cursor: all.next_cursor ?? undefined,
      }),
    });
    expect(rest.items).toHaveLength(1);
    expect(rest.has_more).toBe(false);
    const names = [...all.items, ...rest.items].map((row) => row.full_name);
    expect(names).toEqual(["Bola Adeyemi", "Chidi Eze", "Users Admin"]);

    const searched = await service.listUsers({
      ...scope,
      query: listInstitutionUsersQuerySchema.parse({ search: "bola@" }),
    });
    expect(searched.items.map((row) => row.email)).toEqual([
      "bola@example.edu",
    ]);
    const byRole = await service.listUsers({
      ...scope,
      query: listInstitutionUsersQuerySchema.parse({
        role: RoleCode.PROJECT_SUPERVISOR,
      }),
    });
    expect(byRole.items.map((row) => row.email)).toEqual([
      "chidi@example.edu",
    ]);
    const byDepartment = await service.listUsers({
      ...scope,
      query: listInstitutionUsersQuerySchema.parse({
        department_id: departmentId,
        status: UserAccountStatus.INVITED,
      }),
    });
    expect(byDepartment.items.map((row) => row.email)).toEqual([
      "bola@example.edu",
    ]);
    const activeOnly = await service.listUsers({
      ...scope,
      query: listInstitutionUsersQuerySchema.parse({
        status: UserAccountStatus.ACTIVE,
      }),
    });
    expect(activeOnly.items.map((row) => row.full_name)).toEqual([
      "Users Admin",
    ]);
  });

  it("never lists another tenant's users (BR-01)", async () => {
    const a = await seedTenant("LIST2A");
    const b = await seedTenant("LIST2B");
    await service.createUser({
      ...b,
      body: createBody({ email: "only-b@example.edu" }),
    });
    const listed = await service.listUsers({
      ...a,
      query: listInstitutionUsersQuerySchema.parse({ search: "only-b" }),
    });
    expect(listed.items).toEqual([]);
  });
});

describe("capacity gate (FR-039, AC-F13-03)", () => {
  it("counts ACTIVE + INVITED against contracted_max_users", async () => {
    // Seeded IA is ACTIVE (1); contracted 2 leaves room for exactly one.
    const scope = await seedTenant("CAP1", { contractedMaxUsers: 2 });
    await service.createUser({ ...scope, body: createBody() });
    await expect(
      service.createUser({
        ...scope,
        body: createBody({
          email: "over-capacity@example.edu",
          institutional_id_number: "STU/CAP/002",
        }),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ field: "capacity" })],
    });
  });

  it("deactivated users free capacity", async () => {
    const scope = await seedTenant("CAP2", { contractedMaxUsers: 2 });
    const invited = await service.createUser({ ...scope, body: createBody() });
    await service.deactivateUser({ ...scope, userId: invited.id });
    const replacement = await service.createUser({
      ...scope,
      body: createBody({
        email: "replacement@example.edu",
        institutional_id_number: "STU/CAP/003",
      }),
    });
    expect(replacement.account_status).toBe(UserAccountStatus.INVITED);
  });

  it("serializes concurrent creates so capacity cannot overshoot", async () => {
    const scope = await seedTenant("CAP3", { contractedMaxUsers: 2 });
    const attempts = await Promise.allSettled([
      service.createUser({
        ...scope,
        body: createBody({
          email: "race-one@example.edu",
          institutional_id_number: "STU/RACE/001",
        }),
      }),
      service.createUser({
        ...scope,
        body: createBody({
          email: "race-two@example.edu",
          institutional_id_number: "STU/RACE/002",
        }),
      }),
    ]);
    const fulfilled = attempts.filter((r) => r.status === "fulfilled");
    const rejected = attempts.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(firstRow(rejected)).toMatchObject({
      reason: { code: "VALIDATION_ERROR" },
    });
    const counted = firstRow(
      (
        await sql.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM users
            WHERE institution_id = $1 AND account_status IN ('ACTIVE','INVITED')`,
          [scope.institutionId],
        )
      ).rows,
    );
    expect(counted.count).toBe("2");
  });

  it("enforces the 5,000 ceiling when there is no subscription row", async () => {
    const scope = await seedTenant("CAP4");
    // Seeded IA (1) + 4,999 invited = 5,000 counted users.
    await sql.query(
      `INSERT INTO users (
         institution_id, institutional_id_number, full_name, email, account_status
       )
       SELECT $1, 'BULK/' || g, 'Bulk User ' || g,
              'bulk-' || g || '@example.edu', 'INVITED'
         FROM generate_series(1, 4999) AS g`,
      [scope.institutionId],
    );
    await expect(
      service.createUser({
        ...scope,
        body: createBody({
          email: "five-thousand-and-one@example.edu",
          institutional_id_number: "STU/CAP/5001",
        }),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ field: "capacity" })],
    });
  }, 60_000);
});

describe("profile update (FR-041, FR-042)", () => {
  it("updates profile/department/consent with audit and clears guardian data at 18", async () => {
    const scope = await seedTenant("UPD1");
    const departmentId = await seedDepartment(scope, "PHY1");
    const minor = await service.createUser({
      ...scope,
      body: createBody({
        email: "upd-minor@example.edu",
        is_under_18: true,
        guardian_name: "Guardian One",
        guardian_email: "guardian@example.com",
      }),
    });

    const verified = await service.updateUser({
      ...scope,
      userId: minor.id,
      body: updateInstitutionUserBodySchema.parse({
        full_name: "Adaeze Okafor-Smith",
        primary_department_id: departmentId,
        guardian_consent_status: GuardianConsentStatus.VERIFIED,
      }),
    });
    expect(verified).toMatchObject({
      full_name: "Adaeze Okafor-Smith",
      primary_department_name: "Department PHY1",
      guardian_consent_status: GuardianConsentStatus.VERIFIED,
    });

    const adult = await service.updateUser({
      ...scope,
      userId: minor.id,
      body: updateInstitutionUserBodySchema.parse({ is_under_18: false }),
    });
    expect(adult).toMatchObject({
      is_under_18: false,
      guardian_name: null,
      guardian_email: null,
      guardian_consent_status: GuardianConsentStatus.NOT_REQUIRED_ADULT,
    });
    expect(await auditCodesFor(minor.id)).toEqual([
      "INSTITUTIONAL_USER_CREATED",
      "INSTITUTIONAL_USER_UPDATED",
      "INSTITUTIONAL_USER_UPDATED",
    ]);
  });

  it("reissues the invitation when an INVITED user's email changes", async () => {
    const scope = await seedTenant("UPD2");
    const invited = await service.createUser({ ...scope, body: createBody() });
    const hashBefore = firstRow(
      (
        await sql.query<{ invitation_token_hash: string }>(
          `SELECT invitation_token_hash FROM users WHERE id = $1`,
          [invited.id],
        )
      ).rows,
    ).invitation_token_hash;

    const updated = await service.updateUser({
      ...scope,
      userId: invited.id,
      body: updateInstitutionUserBodySchema.parse({
        email: "adaeze.new@example.edu",
      }),
    });
    expect(updated.email).toBe("adaeze.new@example.edu");
    const hashAfter = firstRow(
      (
        await sql.query<{ invitation_token_hash: string }>(
          `SELECT invitation_token_hash FROM users WHERE id = $1`,
          [invited.id],
        )
      ).rows,
    ).invitation_token_hash;
    expect(hashAfter).not.toBe(hashBefore);
    const events = await outboxEventsFor(invited.id);
    expect(events).toHaveLength(2);
    expect(events[1]?.payload_jsonb["email"]).toBe("adaeze.new@example.edu");
    expect(clearedIdentifiers).toContain(invited.email);
  });

  it("rejects duplicate email/institutional ID on update", async () => {
    const scope = await seedTenant("UPD3");
    const first = await service.createUser({ ...scope, body: createBody() });
    const second = await service.createUser({
      ...scope,
      body: createBody({
        email: "second.upd@example.edu",
        institutional_id_number: "STU/UPD/002",
      }),
    });
    await expect(
      service.updateUser({
        ...scope,
        userId: second.id,
        body: updateInstitutionUserBodySchema.parse({
          email: first.email.toUpperCase(),
        }),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ field: "email" })],
    });
    await expect(
      service.updateUser({
        ...scope,
        userId: second.id,
        body: updateInstitutionUserBodySchema.parse({
          institutional_id_number: first.institutional_id_number.toLowerCase(),
        }),
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [
        expect.objectContaining({ field: "institutional_id_number" }),
      ],
    });
  });
});

describe("deactivate (FR-043, AC-F13-02)", () => {
  it("revokes DB + runtime sessions, clears credentials and preserves history", async () => {
    const scope = await seedTenant("DEACT1");
    const created = await service.createUser({
      ...scope,
      body: createBody({ email: "deact@example.edu" }),
    });
    await sql.query(
      `UPDATE users SET account_status = 'ACTIVE',
              invitation_token_hash = NULL, invitation_expires_at = NULL
        WHERE id = $1`,
      [created.id],
    );
    const session = await sql.query<{ id: string }>(
      `INSERT INTO user_sessions
         (user_id, institution_id, active_role, mfa_verified, expires_at)
       VALUES ($1, $2, 'STUDENT', FALSE, NOW() + INTERVAL '1 day')
       RETURNING id`,
      [created.id, scope.institutionId],
    );
    const sessionId = firstRow(session.rows).id;

    const deactivated = await service.deactivateUser({
      ...scope,
      userId: created.id,
    });
    expect(deactivated.account_status).toBe(UserAccountStatus.DEACTIVATED);
    expect(deactivated.roles).toEqual([RoleCode.STUDENT]);

    const sessionRow = firstRow(
      (
        await sql.query<{ is_revoked: boolean; revoked_reason: string }>(
          `SELECT is_revoked, revoked_reason FROM user_sessions WHERE id = $1`,
          [sessionId],
        )
      ).rows,
    );
    expect(sessionRow).toEqual({
      is_revoked: true,
      revoked_reason: "INSTITUTIONAL_USER_DEACTIVATED",
    });
    expect(deletedSessionIds).toContain(sessionId);
    // Role assignment history survives deactivation.
    const assignments = firstRow(
      (
        await sql.query<{ count: string }>(
          `SELECT count(*)::text AS count FROM user_role_assignments
            WHERE user_id = $1`,
          [created.id],
        )
      ).rows,
    );
    expect(assignments.count).toBe("1");
    expect(await auditCodesFor(created.id)).toContain(
      "INSTITUTIONAL_USER_DEACTIVATED",
    );

    await expect(
      service.deactivateUser({ ...scope, userId: created.id }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("blocks self-deactivation and last-active-IA deactivation", async () => {
    const scope = await seedTenant("DEACT2");
    await expect(
      service.deactivateUser({ ...scope, userId: scope.actor.userId }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ field: "user_id" })],
    });

    // A second IA can be deactivated while the actor remains…
    const secondAdmin = await service.createUser({
      ...scope,
      body: createBody({
        email: "second-admin@example.edu",
        institutional_id_number: "STAFF/ADMIN/002",
        initial_roles: [RoleCode.INSTITUTIONAL_ADMIN],
      }),
    });
    await sql.query(
      `UPDATE users SET account_status = 'ACTIVE' WHERE id = $1`,
      [secondAdmin.id],
    );
    const deactivated = await service.deactivateUser({
      ...scope,
      userId: secondAdmin.id,
    });
    expect(deactivated.account_status).toBe(UserAccountStatus.DEACTIVATED);

    // …but the sole remaining ACTIVE IA cannot, even by another actor id.
    const otherActorScope: TenantScope = {
      ...scope,
      actor: {
        userId: secondAdmin.id,
        activeRole: RoleCode.INSTITUTIONAL_ADMIN,
        ip: "203.0.113.9",
      },
    };
    await expect(
      service.deactivateUser({
        ...otherActorScope,
        userId: scope.actor.userId,
      }),
    ).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      fieldErrors: [expect.objectContaining({ field: "user_id" })],
    });
  });

  it("deactivating an INVITED user kills the pending invitation", async () => {
    const scope = await seedTenant("DEACT3");
    const invited = await service.createUser({ ...scope, body: createBody() });
    await service.deactivateUser({ ...scope, userId: invited.id });
    const row = firstRow(
      (
        await sql.query<{
          account_status: string;
          invitation_token_hash: string | null;
        }>(
          `SELECT account_status, invitation_token_hash FROM users WHERE id = $1`,
          [invited.id],
        )
      ).rows,
    );
    expect(row).toEqual({
      account_status: "DEACTIVATED",
      invitation_token_hash: null,
    });
  });
});

describe("recovery assist (FR-044)", () => {
  it("resends the invitation for an INVITED user, rotating the token", async () => {
    const scope = await seedTenant("REC1");
    const invited = await service.createUser({ ...scope, body: createBody() });
    const hashBefore = firstRow(
      (
        await sql.query<{ invitation_token_hash: string }>(
          `SELECT invitation_token_hash FROM users WHERE id = $1`,
          [invited.id],
        )
      ).rows,
    ).invitation_token_hash;

    const result = await service.recoveryAssist({
      ...scope,
      userId: invited.id,
      body: recoveryAssistBodySchema.parse({}),
    });
    expect(result).toMatchObject({
      user_id: invited.id,
      account_status: UserAccountStatus.INVITED,
      action_taken: "INVITATION_RESENT",
    });
    expect(result.expires_at_utc).not.toBeNull();
    const hashAfter = firstRow(
      (
        await sql.query<{ invitation_token_hash: string }>(
          `SELECT invitation_token_hash FROM users WHERE id = $1`,
          [invited.id],
        )
      ).rows,
    ).invitation_token_hash;
    expect(hashAfter).not.toBe(hashBefore);
    expect(await outboxEventsFor(invited.id)).toHaveLength(2);
    expect(await auditCodesFor(invited.id)).toContain(
      "INSTITUTIONAL_USER_RECOVERY_ASSISTED",
    );

    await expect(
      service.recoveryAssist({
        ...scope,
        userId: invited.id,
        body: recoveryAssistBodySchema.parse({ action: "PASSWORD_RESET" }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("queues a password reset for an ACTIVE user and clears lockout counters", async () => {
    const scope = await seedTenant("REC2");
    const created = await service.createUser({
      ...scope,
      body: createBody({ email: "reset-me@example.edu" }),
    });
    await sql.query(
      `UPDATE users SET account_status = 'ACTIVE', failed_login_attempts = 5,
              locked_until = NOW() + INTERVAL '15 minutes'
        WHERE id = $1`,
      [created.id],
    );
    clearedIdentifiers = [];

    const result = await service.recoveryAssist({
      ...scope,
      userId: created.id,
      body: recoveryAssistBodySchema.parse({}),
    });
    expect(result).toMatchObject({
      account_status: UserAccountStatus.ACTIVE,
      action_taken: "PASSWORD_RESET_EMAIL_QUEUED",
    });
    const row = firstRow(
      (
        await sql.query<{
          password_reset_token_hash: string;
          failed_login_attempts: number;
          locked_until: Date | null;
        }>(
          `SELECT password_reset_token_hash, failed_login_attempts, locked_until
             FROM users WHERE id = $1`,
          [created.id],
        )
      ).rows,
    );
    expect(row.password_reset_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.failed_login_attempts).toBe(0);
    expect(row.locked_until).toBeNull();
    const events = await outboxEventsFor(created.id);
    expect(events.at(-1)?.event_type).toBe("AUTH_PASSWORD_RESET_REQUESTED");
    expect(clearedIdentifiers).toContain("reset-me@example.edu");
    expect(clearedIdentifiers).toContain(
      created.institutional_id_number.toLowerCase(),
    );
  });

  it("clears a login lockout without queueing email", async () => {
    const scope = await seedTenant("REC3");
    const created = await service.createUser({
      ...scope,
      body: createBody({ email: "locked@example.edu" }),
    });
    await sql.query(
      `UPDATE users SET account_status = 'ACTIVE', failed_login_attempts = 9,
              locked_until = NOW() + INTERVAL '30 minutes'
        WHERE id = $1`,
      [created.id],
    );
    clearedIdentifiers = [];
    const eventsBefore = (await outboxEventsFor(created.id)).length;

    const result = await service.recoveryAssist({
      ...scope,
      userId: created.id,
      body: recoveryAssistBodySchema.parse({ action: "CLEAR_LOCKOUT" }),
    });
    expect(result).toMatchObject({
      action_taken: "LOCKOUT_CLEARED",
      expires_at_utc: null,
    });
    expect(clearedIdentifiers).toContain("locked@example.edu");
    expect((await outboxEventsFor(created.id)).length).toBe(eventsBefore);
    const row = firstRow(
      (
        await sql.query<{ failed_login_attempts: number }>(
          `SELECT failed_login_attempts FROM users WHERE id = $1`,
          [created.id],
        )
      ).rows,
    );
    expect(row.failed_login_attempts).toBe(0);
  });

  it("rejects recovery assist for a deactivated user", async () => {
    const scope = await seedTenant("REC4");
    const invited = await service.createUser({ ...scope, body: createBody() });
    await service.deactivateUser({ ...scope, userId: invited.id });
    await expect(
      service.recoveryAssist({
        ...scope,
        userId: invited.id,
        body: recoveryAssistBodySchema.parse({}),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("tenant isolation (BR-01)", () => {
  it("cross-tenant update/deactivate/recovery read as not found", async () => {
    const a = await seedTenant("ISO1A");
    const b = await seedTenant("ISO1B");
    const inB = await service.createUser({
      ...b,
      body: createBody({ email: "iso-b@example.edu" }),
    });

    await expect(
      service.updateUser({
        ...a,
        userId: inB.id,
        body: updateInstitutionUserBodySchema.parse({ full_name: "Hijacked" }),
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(
      service.deactivateUser({ ...a, userId: inB.id }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(
      service.recoveryAssist({
        ...a,
        userId: inB.id,
        body: recoveryAssistBodySchema.parse({}),
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    const row = firstRow(
      (
        await sql.query<{ full_name: string; account_status: string }>(
          `SELECT full_name, account_status FROM users WHERE id = $1`,
          [inB.id],
        )
      ).rows,
    );
    expect(row).toEqual({ full_name: "Adaeze Okafor", account_status: "INVITED" });
  });

  it("rejects a tenant context that disagrees with the session institution", async () => {
    const a = await seedTenant("ISO2A");
    const b = await seedTenant("ISO2B");
    await expect(
      service.listUsers({
        institutionId: a.institutionId,
        tenantContext: b.tenantContext,
        query: listInstitutionUsersQuerySchema.parse({}),
      }),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });
  });
});

describe("bulk CSV import (FR-038, FR-039, AC-F13-01/03)", () => {
  const BULK_HEADER =
    "full_name,email,institutional_id,department_code,initial_roles,is_under_18,guardian_name,guardian_email,guardian_consent_status";

  function bulkCsv(...rows: string[]): string {
    return [BULK_HEADER, ...rows].join("\n");
  }

  async function institutionCounts(institutionId: string) {
    const row = firstRow(
      (
        await sql.query<{ users: string; outbox: string; audit: string }>(
          `SELECT
             (SELECT count(*) FROM users WHERE institution_id = $1)::text AS users,
             (SELECT count(*) FROM transactional_outbox_events WHERE institution_id = $1)::text AS outbox,
             (SELECT count(*) FROM audit_logs WHERE institution_id = $1)::text AS audit`,
          [institutionId],
        )
      ).rows,
    );
    return {
      users: Number(row.users),
      outbox: Number(row.outbox),
      audit: Number(row.audit),
    };
  }

  it("dry-run validates and creates nothing (no users, outbox or audit)", async () => {
    const scope = await seedTenant("BLK1");
    await seedDepartment(scope, "CSCB1");
    const before = await institutionCounts(scope.institutionId);

    const report = await service.bulkImportUsers({
      ...scope,
      dryRun: true,
      csvText: bulkCsv(
        "Adaeze Okafor,blk-adaeze@example.edu,STU/BLK/001,CSCB1,STUDENT,false,,,",
        "Tunde Bello,blk-tunde@example.edu,STF/BLK/002,CSCB1,PROJECT_SUPERVISOR|PROJECT_EXAMINER,false,,,",
      ),
    });

    expect(report).toMatchObject({
      dry_run: true,
      valid: true,
      total_rows: 2,
      valid_rows: 2,
      error_rows: 0,
      errors: [],
      import_id: null,
      created_count: 0,
      capacity: { counted_users: 1, limit: 5000, requested_users: 2 },
    });
    expect(await institutionCounts(scope.institutionId)).toEqual(before);
  });

  it("imports a valid file atomically with roles, invitations and one batch audit", async () => {
    const scope = await seedTenant("BLK2");
    const departmentId = await seedDepartment(scope, "CSCB2");

    const report = await service.bulkImportUsers({
      ...scope,
      dryRun: false,
      csvText: bulkCsv(
        "Adaeze Okafor,blk2-adaeze@example.edu,STU/BLK2/001,CSCB2,STUDENT,false,,,",
        "Tunde Bello,blk2-tunde@example.edu,STF/BLK2/002,cscb2,PROJECT_SUPERVISOR|PROJECT_EXAMINER,false,,,",
        "Admin Two,blk2-admin@example.edu,STF/BLK2/003,,INSTITUTIONAL_ADMIN,false,,,",
        "Young One,blk2-young@example.edu,STU/BLK2/004,CSCB2,STUDENT,true,Mama One,mama-blk2@example.com,PENDING_VERIFICATION",
      ),
    });

    expect(report.valid).toBe(true);
    expect(report.created_count).toBe(4);
    expect(report.created_user_ids).toHaveLength(4);
    expect(report.import_id).not.toBeNull();

    const users = (
      await sql.query<{
        email: string;
        account_status: string;
        primary_department_id: string | null;
        mfa_required: boolean;
        guardian_consent_status: string;
      }>(
        `SELECT email, account_status, primary_department_id, mfa_required,
                guardian_consent_status
           FROM users WHERE id = ANY($1::uuid[]) ORDER BY email`,
        [report.created_user_ids],
      )
    ).rows;
    expect(users).toHaveLength(4);
    expect(users.every((user) => user.account_status === "INVITED")).toBe(true);
    expect(
      users.find((user) => user.email === "blk2-adaeze@example.edu")
        ?.primary_department_id,
    ).toBe(departmentId);
    expect(
      users.find((user) => user.email === "blk2-admin@example.edu")
        ?.mfa_required,
    ).toBe(true);
    expect(
      users.find((user) => user.email === "blk2-young@example.edu")
        ?.guardian_consent_status,
    ).toBe("PENDING_VERIFICATION");

    const roles = (
      await sql.query<{ role_code: string }>(
        `SELECT role_code FROM user_role_assignments
          WHERE user_id = ANY($1::uuid[])`,
        [report.created_user_ids],
      )
    ).rows
      .map((row) => row.role_code)
      .sort();
    expect(roles).toEqual([
      "INSTITUTIONAL_ADMIN",
      "PROJECT_EXAMINER",
      "PROJECT_SUPERVISOR",
      "STUDENT",
      "STUDENT",
    ]);

    const counts = await institutionCounts(scope.institutionId);
    expect(counts.outbox).toBe(4);
    expect(counts.audit).toBe(1);
    expect(await auditCodesFor(report.import_id ?? "")).toEqual([
      "INSTITUTIONAL_USERS_BULK_IMPORTED",
    ]);
    for (const userId of report.created_user_ids) {
      const events = await outboxEventsFor(userId);
      expect(events).toHaveLength(1);
      expect(events[0]?.event_type).toBe(
        INSTITUTIONAL_USER_INVITATION_EVENT_TYPE,
      );
    }
  });

  it("one bad row rejects the whole batch with a per-row report and no writes", async () => {
    const scope = await seedTenant("BLK3");
    await seedDepartment(scope, "CSCB3");
    await seedDepartment(scope, "OLDB3", "ARCHIVED");
    const existing = await service.createUser({
      ...scope,
      body: createBody({
        email: "blk3-existing@example.edu",
        institutional_id_number: "STU/BLK3/EXISTING",
      }),
    });
    expect(existing.account_status).toBe(UserAccountStatus.INVITED);
    const before = await institutionCounts(scope.institutionId);

    const report = await service.bulkImportUsers({
      ...scope,
      dryRun: false,
      csvText: bulkCsv(
        "Good Row,blk3-good@example.edu,STU/BLK3/001,CSCB3,STUDENT,false,,,",
        "Dupe Email,BLK3-GOOD@example.edu,STU/BLK3/002,CSCB3,STUDENT,false,,,",
        "Existing Email,blk3-existing@example.edu,STU/BLK3/003,CSCB3,STUDENT,false,,,",
        "Existing Id,blk3-other@example.edu,stu/blk3/existing,CSCB3,STUDENT,false,,,",
        "Unknown Dept,blk3-nodept@example.edu,STU/BLK3/005,NOPE,STUDENT,false,,,",
        "Archived Dept,blk3-arch@example.edu,STU/BLK3/006,OLDB3,STUDENT,false,,,",
        "Mixed Roles,blk3-mixed@example.edu,STF/BLK3/007,CSCB3,STUDENT|PROJECT_EXAMINER,false,,,",
        "Adult Guardian,blk3-adult@example.edu,STU/BLK3/008,CSCB3,STUDENT,false,Some Guardian,guardian-blk3@example.com,",
      ),
    });

    expect(report.valid).toBe(false);
    expect(report.created_count).toBe(0);
    expect(report.total_rows).toBe(8);
    const codes = report.errors.map(
      (error) => `${String(error.row)}:${error.code}`,
    );
    expect(codes).toContain("3:DUPLICATE_IN_FILE");
    expect(codes).toContain("4:EMAIL_ALREADY_EXISTS");
    expect(codes).toContain("5:INSTITUTIONAL_ID_ALREADY_EXISTS");
    expect(codes).toContain("6:UNKNOWN_DEPARTMENT_CODE");
    expect(codes).toContain("7:DEPARTMENT_ARCHIVED");
    expect(codes).toContain("8:ROLE_INCOMPATIBLE");
    expect(codes).toContain("9:GUARDIAN_INCONSISTENT");
    expect(await institutionCounts(scope.institutionId)).toEqual(before);
  });

  it("capacity binds the entire batch in dry-run and import alike", async () => {
    // Seeded IA (1) + contracted 3 leaves room for exactly two.
    const scope = await seedTenant("BLK4", { contractedMaxUsers: 3 });
    const threeRows = bulkCsv(
      "One User,blk4-one@example.edu,STU/BLK4/001,,STUDENT,false,,,",
      "Two User,blk4-two@example.edu,STU/BLK4/002,,STUDENT,false,,,",
      "Three User,blk4-three@example.edu,STU/BLK4/003,,STUDENT,false,,,",
    );

    const preview = await service.bulkImportUsers({
      ...scope,
      dryRun: true,
      csvText: threeRows,
    });
    expect(preview.valid).toBe(false);
    expect(preview.errors).toEqual([
      expect.objectContaining({ row: null, code: "CAPACITY_EXCEEDED" }),
    ]);
    expect(preview.capacity).toEqual({
      counted_users: 1,
      limit: 3,
      requested_users: 3,
    });

    const rejected = await service.bulkImportUsers({
      ...scope,
      dryRun: false,
      csvText: threeRows,
    });
    expect(rejected.valid).toBe(false);
    expect((await institutionCounts(scope.institutionId)).users).toBe(1);

    const imported = await service.bulkImportUsers({
      ...scope,
      dryRun: false,
      csvText: bulkCsv(
        "One User,blk4-one@example.edu,STU/BLK4/001,,STUDENT,false,,,",
        "Two User,blk4-two@example.edu,STU/BLK4/002,,STUDENT,false,,,",
      ),
    });
    expect(imported.valid).toBe(true);
    expect(imported.created_count).toBe(2);
  });

  it("serializes a bulk import against a concurrent single create at the capacity boundary", async () => {
    // Room for exactly one more user; bulk (1 row) races single-create.
    const scope = await seedTenant("BLK5", { contractedMaxUsers: 2 });
    const [bulk, single] = await Promise.allSettled([
      service.bulkImportUsers({
        ...scope,
        dryRun: false,
        csvText: bulkCsv(
          "Bulk Racer,blk5-bulk@example.edu,STU/BLK5/001,,STUDENT,false,,,",
        ),
      }),
      service.createUser({
        ...scope,
        body: createBody({
          email: "blk5-single@example.edu",
          institutional_id_number: "STU/BLK5/002",
        }),
      }),
    ]);
    const bulkWon =
      bulk.status === "fulfilled" && bulk.value.valid;
    const singleWon = single.status === "fulfilled";
    expect(bulkWon !== singleWon).toBe(true);
    if (bulk.status === "fulfilled" && !bulk.value.valid) {
      expect(bulk.value.errors).toEqual([
        expect.objectContaining({ code: "CAPACITY_EXCEEDED" }),
      ]);
    }
    expect((await institutionCounts(scope.institutionId)).users).toBe(2);
  });

  it("department codes from another tenant do not resolve, and tenant mismatch is denied", async () => {
    const a = await seedTenant("BLK6A");
    const b = await seedTenant("BLK6B");
    await seedDepartment(b, "ONLYB6");

    const report = await service.bulkImportUsers({
      ...a,
      dryRun: true,
      csvText: bulkCsv(
        "Cross Tenant,blk6-cross@example.edu,STU/BLK6/001,ONLYB6,STUDENT,false,,,",
      ),
    });
    expect(report.valid).toBe(false);
    expect(report.errors).toEqual([
      expect.objectContaining({ code: "UNKNOWN_DEPARTMENT_CODE" }),
    ]);

    await expect(
      service.bulkImportUsers({
        institutionId: a.institutionId,
        tenantContext: b.tenantContext,
        actor: a.actor,
        dryRun: true,
        csvText: bulkCsv(
          "Mismatch,blk6-mismatch@example.edu,STU/BLK6/002,,STUDENT,false,,,",
        ),
      }),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });
  });
});

describe("role replacement (F-14, FR-045–FR-048, AC-F14-01…03)", () => {
  async function seedTarget(
    scope: TenantScope,
    roles: RoleCode[],
    status: "ACTIVE" | "INVITED" | "DEACTIVATED" = "ACTIVE",
  ): Promise<string> {
    const created = await service.createUser({
      ...scope,
      body: createBody({ initial_roles: roles }),
    });
    if (status !== "INVITED") {
      await sql.query(
        `UPDATE users SET account_status = $2 WHERE id = $1`,
        [created.id, status],
      );
    }
    return created.id;
  }

  async function seedSession(
    scope: TenantScope,
    userId: string,
    activeRole: RoleCode,
  ): Promise<string> {
    const row = await sql.query<{ id: string }>(
      `INSERT INTO user_sessions
         (user_id, institution_id, active_role, mfa_verified, expires_at)
       VALUES ($1, $2, $3, TRUE, NOW() + INTERVAL '1 hour')
       RETURNING id`,
      [userId, scope.institutionId, activeRole],
    );
    return firstRow(row.rows).id;
  }

  async function assignmentsFor(userId: string) {
    const rows = await sql.query<{
      id: string;
      role_code: string;
      status: string;
      assigned_by_user_id: string;
      revoked_at: Date | null;
    }>(
      `SELECT id, role_code, status, assigned_by_user_id, revoked_at
         FROM user_role_assignments WHERE user_id = $1
        ORDER BY role_code ASC`,
      [userId],
    );
    return rows.rows;
  }

  function rolesBody(roles: RoleCode[]) {
    return replaceInstitutionUserRolesBodySchema.parse({ roles });
  }

  it("grants staff multi-role, revokes with session invalidation, and re-assign reactivates the same row (AC-F14-01, FR-227)", async () => {
    const scope = await seedTenant("ROL1");
    const targetId = await seedTarget(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const sessionId = await seedSession(
      scope,
      targetId,
      RoleCode.PROJECT_SUPERVISOR,
    );
    const supervisorRowId = firstRow(await assignmentsFor(targetId)).id;

    // Pure addition of a non-mandatory role: no session revocation.
    const granted = await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([
        RoleCode.PROJECT_SUPERVISOR,
        RoleCode.PROJECT_EXAMINER,
      ]),
    });
    expect(granted.roles).toEqual([
      RoleCode.PROJECT_SUPERVISOR,
      RoleCode.PROJECT_EXAMINER,
    ]);
    expect(deletedSessionIds).not.toContain(sessionId);

    // Removal revokes the live session (DB + runtime) immediately.
    const revoked = await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([RoleCode.PROJECT_EXAMINER]),
    });
    expect(revoked.roles).toEqual([RoleCode.PROJECT_EXAMINER]);
    const session = firstRow(
      (
        await sql.query<{ is_revoked: boolean; revoked_reason: string }>(
          `SELECT is_revoked, revoked_reason FROM user_sessions WHERE id = $1`,
          [sessionId],
        )
      ).rows,
    );
    expect(session).toEqual({
      is_revoked: true,
      revoked_reason: "ROLE_REVOKED",
    });
    expect(deletedSessionIds).toContain(sessionId);
    const archived = (await assignmentsFor(targetId)).find(
      (row) => row.role_code === RoleCode.PROJECT_SUPERVISOR,
    );
    expect(archived).toMatchObject({
      id: supervisorRowId,
      status: "ARCHIVED",
    });
    expect(archived?.revoked_at).not.toBeNull();

    // Re-assignment reactivates the same row instead of inserting a second.
    await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([
        RoleCode.PROJECT_SUPERVISOR,
        RoleCode.PROJECT_EXAMINER,
      ]),
    });
    const rows = await assignmentsFor(targetId);
    expect(rows).toHaveLength(2);
    expect(
      rows.find((row) => row.role_code === RoleCode.PROJECT_SUPERVISOR),
    ).toMatchObject({
      id: supervisorRowId,
      status: "ACTIVE",
      assigned_by_user_id: scope.actor.userId,
      revoked_at: null,
    });

    // Audit carries the before/after diff (AC-F82-01).
    expect(await auditCodesFor(targetId)).toEqual([
      "INSTITUTIONAL_USER_CREATED",
      "INSTITUTIONAL_USER_ROLES_UPDATED",
      "INSTITUTIONAL_USER_ROLES_UPDATED",
      "INSTITUTIONAL_USER_ROLES_UPDATED",
    ]);
    const audit = firstRow(
      (
        await sql.query<{
          previous_state_jsonb: Record<string, unknown>;
          resulting_state_jsonb: Record<string, unknown>;
        }>(
          `SELECT previous_state_jsonb, resulting_state_jsonb FROM audit_logs
            WHERE target_entity_id = $1
              AND action_code = 'INSTITUTIONAL_USER_ROLES_UPDATED'
            ORDER BY sequence_num ASC LIMIT 1 OFFSET 1`,
          [targetId],
        )
      ).rows,
    );
    expect(audit.previous_state_jsonb).toMatchObject({
      roles: [RoleCode.PROJECT_SUPERVISOR, RoleCode.PROJECT_EXAMINER],
    });
    expect(audit.resulting_state_jsonb).toMatchObject({
      roles: [RoleCode.PROJECT_EXAMINER],
      removed_roles: [RoleCode.PROJECT_SUPERVISOR],
      revoked_session_count: 1,
    });
  });

  it("enforces STUDENT exclusivity in both directions; conversion replaces the set (AC-F14-02)", async () => {
    const scope = await seedTenant("ROL2");
    const studentId = await seedTarget(scope, [RoleCode.STUDENT]);

    // Mixed sets are rejected at the boundary, whichever side came first.
    expect(() =>
      rolesBody([RoleCode.STUDENT, RoleCode.PROJECT_EXAMINER]),
    ).toThrow();
    expect(() =>
      rolesBody([RoleCode.PROJECT_COORDINATOR, RoleCode.STUDENT]),
    ).toThrow();

    // Student → staff and staff → student are replacements, not mixes.
    const asExaminer = await service.updateUserRoles({
      ...scope,
      userId: studentId,
      body: rolesBody([RoleCode.PROJECT_EXAMINER]),
    });
    expect(asExaminer.roles).toEqual([RoleCode.PROJECT_EXAMINER]);
    const backToStudent = await service.updateUserRoles({
      ...scope,
      userId: studentId,
      body: rolesBody([RoleCode.STUDENT]),
    });
    expect(backToStudent.roles).toEqual([RoleCode.STUDENT]);
  });

  it("sets mfa_required on Coordinator grant, revokes sessions, and keeps the flag sticky (AC-F14-03)", async () => {
    const scope = await seedTenant("ROL3");
    const targetId = await seedTarget(scope, [RoleCode.PROJECT_SUPERVISOR]);
    await sql.query(`UPDATE users SET mfa_required = FALSE WHERE id = $1`, [
      targetId,
    ]);
    const sessionId = await seedSession(
      scope,
      targetId,
      RoleCode.PROJECT_SUPERVISOR,
    );

    const granted = await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([
        RoleCode.PROJECT_SUPERVISOR,
        RoleCode.PROJECT_COORDINATOR,
      ]),
    });
    expect(granted.mfa_required).toBe(true);
    expect(deletedSessionIds).toContain(sessionId);

    const revoked = await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
    });
    expect(revoked.mfa_required).toBe(true);
    const row = firstRow(
      (
        await sql.query<{ mfa_required: boolean }>(
          `SELECT mfa_required FROM users WHERE id = $1`,
          [targetId],
        )
      ).rows,
    );
    expect(row.mfa_required).toBe(true);
  });

  it("blocks self-demotion and last-active-IA demotion, race-safely", async () => {
    const scope = await seedTenant("ROL4");

    // Self-removal of IA is blocked even before the last-IA check.
    await expect(
      service.updateUserRoles({
        ...scope,
        userId: scope.actor.userId,
        body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Two active IAs demoting each other concurrently: exactly one wins,
    // and one active IA remains.
    const secondIaId = await seedTarget(scope, [
      RoleCode.INSTITUTIONAL_ADMIN,
    ]);
    const secondScope: TenantScope = {
      ...scope,
      actor: { ...scope.actor, userId: secondIaId },
    };
    const results = await Promise.allSettled([
      service.updateUserRoles({
        ...scope,
        userId: secondIaId,
        body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
      }),
      service.updateUserRoles({
        ...secondScope,
        userId: scope.actor.userId,
        body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected");
    expect(
      (rejected as PromiseRejectedResult).reason,
    ).toMatchObject({
      code: expect.stringMatching(
        /VALIDATION_ERROR|OUT_OF_ASSIGNMENT_SCOPE/,
      ),
    });
    const activeIas = await sql.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
         FROM user_role_assignments a
         JOIN users u ON u.id = a.user_id
        WHERE a.institution_id = $1
          AND a.role_code = 'INSTITUTIONAL_ADMIN'
          AND a.status = 'ACTIVE'
          AND u.account_status = 'ACTIVE'`,
      [scope.institutionId],
    );
    expect(firstRow(activeIas.rows).count).toBe("1");
  });

  it("blocks Coordinator removal while an active appointment exists", async () => {
    const scope = await seedTenant("ROL5");
    const departmentId = await seedDepartment(scope, "CSC5");
    const targetId = await seedTarget(scope, [
      RoleCode.PROJECT_COORDINATOR,
      RoleCode.PROJECT_SUPERVISOR,
    ]);
    const faculty = firstRow(
      (
        await sql.query<{ faculty_id: string }>(
          `SELECT faculty_id FROM departments WHERE id = $1`,
          [departmentId],
        )
      ).rows,
    );
    const programme = await sql.query<{ id: string }>(
      `INSERT INTO programmes
         (institution_id, faculty_id, department_id, name, code)
       VALUES ($1, $2, $3, 'B.Sc. Computer Science', 'CSC')
       RETURNING id`,
      [scope.institutionId, faculty.faculty_id, departmentId],
    );
    const session = await sql.query<{ id: string }>(
      `INSERT INTO academic_sessions
         (institution_id, session_label, start_date, end_date, status)
       VALUES ($1, '2026/2027', '2026-09-01', '2027-06-30', 'ACTIVE')
       RETURNING id`,
      [scope.institutionId],
    );
    const appointment = await sql.query<{ id: string }>(
      `INSERT INTO coordinator_appointments
         (institution_id, user_id, programme_id, academic_session_id,
          appointed_by_user_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [
        scope.institutionId,
        targetId,
        firstRow(programme.rows).id,
        firstRow(session.rows).id,
        scope.actor.userId,
      ],
    );

    await expect(
      service.updateUserRoles({
        ...scope,
        userId: targetId,
        body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await sql.query(
      `UPDATE coordinator_appointments
          SET status = 'ARCHIVED', revoked_at = NOW() WHERE id = $1`,
      [firstRow(appointment.rows).id],
    );
    const updated = await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
    });
    expect(updated.roles).toEqual([RoleCode.PROJECT_SUPERVISOR]);
  });

  it("blocks Supervisor removal while the record is not INACTIVE", async () => {
    const scope = await seedTenant("ROL6");
    const departmentId = await seedDepartment(scope, "CSC6");
    const targetId = await seedTarget(scope, [
      RoleCode.PROJECT_SUPERVISOR,
      RoleCode.PROJECT_EXAMINER,
    ]);
    await sql.query(
      `INSERT INTO supervisor_records
         (institution_id, user_id, primary_department_id, academic_title,
          eligibility_status)
       VALUES ($1, $2, $3, 'Dr.', 'AVAILABLE')`,
      [scope.institutionId, targetId, departmentId],
    );

    await expect(
      service.updateUserRoles({
        ...scope,
        userId: targetId,
        body: rolesBody([RoleCode.PROJECT_EXAMINER]),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await sql.query(
      `UPDATE supervisor_records SET eligibility_status = 'INACTIVE'
        WHERE user_id = $1`,
      [targetId],
    );
    const updated = await service.updateUserRoles({
      ...scope,
      userId: targetId,
      body: rolesBody([RoleCode.PROJECT_EXAMINER]),
    });
    expect(updated.roles).toEqual([RoleCode.PROJECT_EXAMINER]);
  });

  it("allows INVITED re-role, rejects DEACTIVATED and cross-tenant targets, and treats an unchanged set as a no-op", async () => {
    const scope = await seedTenant("ROL7");
    const other = await seedTenant("ROL7B");

    const invitedId = await seedTarget(
      scope,
      [RoleCode.STUDENT],
      "INVITED",
    );
    const reRoled = await service.updateUserRoles({
      ...scope,
      userId: invitedId,
      body: rolesBody([RoleCode.PROJECT_EXAMINER]),
    });
    expect(reRoled).toMatchObject({
      account_status: UserAccountStatus.INVITED,
      roles: [RoleCode.PROJECT_EXAMINER],
    });

    const deactivatedId = await seedTarget(
      scope,
      [RoleCode.PROJECT_SUPERVISOR],
      "DEACTIVATED",
    );
    await expect(
      service.updateUserRoles({
        ...scope,
        userId: deactivatedId,
        body: rolesBody([RoleCode.PROJECT_EXAMINER]),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Cross-tenant target reads as 404, and a non-IA actor is denied even
    // inside the service (defense in depth behind the controller gate).
    await expect(
      service.updateUserRoles({
        ...other,
        userId: invitedId,
        body: rolesBody([RoleCode.STUDENT]),
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });
    await expect(
      service.updateUserRoles({
        ...scope,
        actor: { ...scope.actor, userId: invitedId },
        userId: invitedId,
        body: rolesBody([RoleCode.STUDENT]),
      }),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });

    // Unchanged set: no audit record, no session revocation.
    const activeId = await seedTarget(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const sessionId = await seedSession(
      scope,
      activeId,
      RoleCode.PROJECT_SUPERVISOR,
    );
    const auditsBefore = (await auditCodesFor(activeId)).length;
    const unchanged = await service.updateUserRoles({
      ...scope,
      userId: activeId,
      body: rolesBody([RoleCode.PROJECT_SUPERVISOR]),
    });
    expect(unchanged.roles).toEqual([RoleCode.PROJECT_SUPERVISOR]);
    expect((await auditCodesFor(activeId)).length).toBe(auditsBefore);
    expect(deletedSessionIds).not.toContain(sessionId);
  });
});
