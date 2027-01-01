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
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import { CohortStudentService } from "../../../modules/coordinator/cohort-student.service.js";
import { listCohortStudentsQuerySchema } from "../../../modules/coordinator/schemas/cohort-students.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: CohortStudentService;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

let counter = 0;
function uniq(prefix: string): string {
  counter += 1;
  return `${prefix}${String(counter)}`;
}

interface Tenant {
  institutionId: string;
  adminId: string;
}

async function seedTenant(
  code: string,
  options: { contractedMaxUsers?: number } = {},
): Promise<Tenant> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Cohort Contact', $3, 'ACTIVE') RETURNING id`,
    [
      `Cohort University ${code}`,
      code.slice(0, 20).toLowerCase(),
      `cohort-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const adminId = await seedUser(institutionId, "ADMIN");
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
        `Cohort University ${code}`,
        `billing-${code.toLowerCase()}@example.edu`,
      ],
    );
  }
  return { institutionId, adminId };
}

async function seedUser(
  institutionId: string,
  code: string,
  options: {
    status?: "ACTIVE" | "INVITED" | "DEACTIVATED";
    institutionalId?: string | null;
    email?: string;
    fullName?: string;
  } = {},
): Promise<string> {
  const tag = uniq(code);
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, $5, FALSE, FALSE) RETURNING id`,
    [
      institutionId,
      options.institutionalId === undefined
        ? `${tag}/001`
        : options.institutionalId,
      options.fullName ?? `User ${tag}`,
      options.email ?? `${tag.toLowerCase()}@example.edu`,
      options.status ?? "ACTIVE",
    ],
  );
  return firstRow(user.rows).id;
}

async function seedRole(
  tenant: Tenant,
  userId: string,
  role: string,
): Promise<void> {
  await sql.query(
    `INSERT INTO user_role_assignments
       (institution_id, user_id, role_code, assigned_by_user_id)
     VALUES ($1, $2, $3, $4)`,
    [tenant.institutionId, userId, role, tenant.adminId],
  );
}

async function seedStudent(
  tenant: Tenant,
  code: string,
  options: Parameters<typeof seedUser>[2] = {},
): Promise<string> {
  const userId = await seedUser(tenant.institutionId, code, options);
  await seedRole(tenant, userId, "STUDENT");
  return userId;
}

async function seedHierarchy(
  tenant: Tenant,
  code: string,
  programmeStatus: "ACTIVE" | "ARCHIVED" = "ACTIVE",
): Promise<{ departmentId: string; programmeId: string }> {
  const tag = uniq(code);
  const faculty = await sql.query<{ id: string }>(
    `INSERT INTO faculties (institution_id, name, code, status)
     VALUES ($1, $2, $3, 'ACTIVE') RETURNING id`,
    [tenant.institutionId, `Faculty ${tag}`, `F${tag}`.slice(0, 20)],
  );
  const department = await sql.query<{ id: string }>(
    `INSERT INTO departments (institution_id, faculty_id, name, code, status)
     VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
    [
      tenant.institutionId,
      firstRow(faculty.rows).id,
      `Department ${tag}`,
      tag.slice(0, 20),
    ],
  );
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes
       (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      tenant.institutionId,
      firstRow(faculty.rows).id,
      firstRow(department.rows).id,
      `B.Sc. ${tag}`,
      tag.slice(0, 20),
      programmeStatus,
    ],
  );
  return {
    departmentId: firstRow(department.rows).id,
    programmeId: firstRow(programme.rows).id,
  };
}

async function seedSession(
  tenant: Tenant,
  status: "UPCOMING" | "ACTIVE" | "CLOSED" = "ACTIVE",
): Promise<string> {
  const tag = uniq("S");
  const row = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [tenant.institutionId, `2026/2027-${tag}`, status],
  );
  return firstRow(row.rows).id;
}

interface CoordinatorCommandBase {
  institutionId: string;
  tenantContext: TenantContext;
  actor: { userId: string; activeRole: RoleCode; ip: string };
  appointmentId: string;
}

async function seedCoordinator(
  tenant: Tenant,
  programmeId: string,
  sessionId: string,
  options: { appointmentStatus?: "ACTIVE" | "ARCHIVED" } = {},
): Promise<CoordinatorCommandBase & { coordinatorId: string }> {
  const coordinatorId = await seedUser(tenant.institutionId, "COORD");
  await seedRole(tenant, coordinatorId, "PROJECT_COORDINATOR");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status,
        appointed_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      tenant.institutionId,
      coordinatorId,
      programmeId,
      sessionId,
      options.appointmentStatus ?? "ACTIVE",
      tenant.adminId,
    ],
  );
  const appointmentId = firstRow(appointment.rows).id;
  return {
    coordinatorId,
    institutionId: tenant.institutionId,
    appointmentId,
    tenantContext: {
      institutionId: tenant.institutionId,
      isPlatformAdmin: false,
      activeRole: RoleCode.PROJECT_COORDINATOR,
      coordinatorAppointmentId: appointmentId,
    },
    actor: {
      userId: coordinatorId,
      activeRole: RoleCode.PROJECT_COORDINATOR,
      ip: "203.0.113.9",
    },
  };
}

/** Tenant + ACTIVE programme/session + coordinator, ready to register. */
async function seedScope(
  code: string,
  options: {
    contractedMaxUsers?: number;
    sessionStatus?: "UPCOMING" | "ACTIVE" | "CLOSED";
    programmeStatus?: "ACTIVE" | "ARCHIVED";
    appointmentStatus?: "ACTIVE" | "ARCHIVED";
  } = {},
) {
  const tenant = await seedTenant(code, options);
  const { departmentId, programmeId } = await seedHierarchy(
    tenant,
    "CSC",
    options.programmeStatus ?? "ACTIVE",
  );
  const sessionId = await seedSession(tenant, options.sessionStatus ?? "ACTIVE");
  const command = await seedCoordinator(tenant, programmeId, sessionId, options);
  return { tenant, departmentId, programmeId, sessionId, command };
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
    payload_jsonb: Record<string, unknown>;
  }>(
    `SELECT event_type, payload_jsonb
       FROM transactional_outbox_events
      WHERE aggregate_id = $1 ORDER BY created_at ASC, id ASC`,
    [aggregateId],
  );
  return rows.rows;
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  status: number,
  field?: string,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    expect((error as AppError).status).toBe(status);
    if (field !== undefined) {
      expect(
        (error as AppError).fieldErrors?.map((entry) => entry.field),
      ).toContain(field);
    }
    return;
  }
  throw new Error(`expected AppError ${code}`);
}

function listQuery(query: Record<string, unknown> = {}) {
  return listCohortStudentsQuerySchema.parse(query);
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
    await sql.query(
      await readFile(join(MIGRATIONS_DIR, migration, "migration.sql"), "utf8"),
    );
  }

  db = new PrismaClient({ adapter: new PrismaPg({ connectionString }) });
  const runInTenantTransaction: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) => withTenantTransaction(context, handler, { client: db, ...options });
  service = new CohortStudentService({
    dependencies: {
      prisma: db,
      runInTenantTransaction,
      auditWriter: { appendAuditRecord },
      payloadCipher: new PayloadCipher(TEST_CIPHER_KEY),
    },
  });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);


const HEADER = "full_name,email,matriculation_number,is_under_18";
const HEADER_G =
  "full_name,email,matriculation_number,is_under_18,guardian_name,guardian_email,guardian_consent_status";

async function countsFor(institutionId: string) {
  const row = await sql.query<{
    users: string;
    registrations: string;
    outbox: string;
    audits: string;
  }>(
    `SELECT
       (SELECT count(*) FROM users WHERE institution_id = $1)::text AS users,
       (SELECT count(*) FROM student_project_registrations WHERE institution_id = $1)::text AS registrations,
       (SELECT count(*) FROM transactional_outbox_events WHERE institution_id = $1)::text AS outbox,
       (SELECT count(*) FROM audit_logs WHERE institution_id = $1)::text AS audits`,
    [institutionId],
  );
  return firstRow(row.rows);
}

describe("bulk cohort import (F-19 Step 2)", () => {
  it("imports mixed existing + new rows atomically with one batch audit", async () => {
    const { tenant, departmentId, command } = await seedScope("BULK1");
    const existingId = await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/001",
      email: "existing@example.edu",
      fullName: "Existing Student",
      status: "INVITED",
    });

    const report = await service.bulkImportStudents({
      ...command,
      dryRun: false,
      csvText: [
        HEADER,
        // Identity fields differ in name: existing account is authoritative.
        "Wrong Name,existing@example.edu,CSC/2022/001,false",
        "New Student,new@example.edu,CSC/2022/002,false",
      ].join("\n"),
    });

    expect(report).toMatchObject({
      dry_run: false,
      valid: true,
      total_rows: 2,
      valid_rows: 2,
      error_rows: 0,
      existing_student_rows: 1,
      new_student_rows: 1,
      created_count: 2,
    });
    expect(report.capacity.requested_users).toBe(1);
    expect(report.created_registration_ids).toHaveLength(2);
    expect(report.created_user_ids).toHaveLength(1);
    expect(report.import_id).not.toBeNull();

    const newUser = await sql.query<{
      account_status: string;
      primary_department_id: string;
      full_name: string;
    }>(`SELECT account_status, primary_department_id, full_name FROM users WHERE id = $1`, [
      report.created_user_ids[0],
    ]);
    expect(firstRow(newUser.rows)).toMatchObject({
      account_status: "INVITED",
      primary_department_id: departmentId,
      full_name: "New Student",
    });
    const existing = await sql.query<{ full_name: string }>(
      `SELECT full_name FROM users WHERE id = $1`,
      [existingId],
    );
    expect(firstRow(existing.rows).full_name).toBe("Existing Student");

    // One batch audit, counts/IDs only — no CSV content.
    expect(await auditCodesFor(report.import_id ?? "")).toEqual([
      "COHORT_REGISTRATIONS_BULK_IMPORTED",
    ]);
    const audit = await sql.query<{ resulting_state_jsonb: Record<string, unknown> }>(
      `SELECT resulting_state_jsonb FROM audit_logs WHERE target_entity_id = $1`,
      [report.import_id],
    );
    expect(firstRow(audit.rows).resulting_state_jsonb).toMatchObject({
      total_rows: 2,
      created_count: 2,
      existing_student_count: 1,
      new_student_count: 1,
    });
    expect(JSON.stringify(firstRow(audit.rows).resulting_state_jsonb)).not.toContain(
      "@example.edu",
    );

    // Invitation for the new user only; cohort notification for both.
    const counts = await countsFor(tenant.institutionId);
    expect(counts.registrations).toBe("2");
    expect(counts.outbox).toBe("3");
  });

  it("dry-run previews classification and writes nothing", async () => {
    const { tenant, command } = await seedScope("BULK2");
    await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/010",
      email: "known@example.edu",
    });
    const before = await countsFor(tenant.institutionId);

    const report = await service.bulkImportStudents({
      ...command,
      dryRun: true,
      csvText: [
        HEADER,
        "Known Student,known@example.edu,CSC/2022/010,false",
        "Fresh Student,fresh@example.edu,CSC/2022/011,false",
      ].join("\n"),
    });

    expect(report).toMatchObject({
      dry_run: true,
      valid: true,
      existing_student_rows: 1,
      new_student_rows: 1,
      created_count: 0,
      import_id: null,
    });
    expect(report.capacity.requested_users).toBe(1);
    expect(await countsFor(tenant.institutionId)).toEqual(before);
  });

  it("rejected import writes nothing and reports every problem without echoing cells", async () => {
    const { tenant, command } = await seedScope("BULK3");
    const registeredId = await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/020",
      email: "registered@example.edu",
    });
    await service.registerStudent({
      ...command,
      body: { student_user_id: registeredId },
    });
    const before = await countsFor(tenant.institutionId);

    const report = await service.bulkImportStudents({
      ...command,
      dryRun: false,
      csvText: [
        HEADER,
        "Dup One,dup@example.edu,CSC/2022/021,false",
        "Dup Two,DUP@example.edu,CSC/2022/022,false",
        "Already In,registered@example.edu,CSC/2022/020,false",
        "Good Row,good@example.edu,CSC/2022/023,false",
      ].join("\n"),
    });

    expect(report.valid).toBe(false);
    expect(report.created_count).toBe(0);
    const codes = report.errors.map((error) => error.code);
    expect(codes).toContain("DUPLICATE_IN_FILE");
    expect(codes).toContain("ALREADY_REGISTERED_IN_COHORT");
    expect(JSON.stringify(report.errors)).not.toContain("dup@example.edu");
    expect(await countsFor(tenant.institutionId)).toEqual(before);
  });

  it("identity mismatches, deactivated, non-student and foreign emails are per-row errors", async () => {
    const { tenant, command } = await seedScope("BULK4");
    await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/030",
      email: "alpha@example.edu",
    });
    await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/031",
      email: "beta@example.edu",
    });
    await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/032",
      email: "gone@example.edu",
      status: "DEACTIVATED",
    });
    const staffId = await seedUser(tenant.institutionId, "STF", {
      institutionalId: "STF/001",
      email: "staff@example.edu",
    });
    await seedRole(tenant, staffId, "PROJECT_SUPERVISOR");
    const other = await seedTenant("BULK4X");
    await seedStudent(other, "STU", {
      institutionalId: "CSC/2022/099",
      email: "foreign@example.edu",
    });
    const before = await countsFor(tenant.institutionId);

    const report = await service.bulkImportStudents({
      ...command,
      dryRun: true,
      csvText: [
        HEADER,
        "Crossed,alpha@example.edu,CSC/2022/031,false",
        "Wrong Matric,alpha@example.edu,CSC/2022/777,false",
        "Wrong Email,other@example.edu,CSC/2022/030,false",
        "Gone Student,gone@example.edu,CSC/2022/032,false",
        "Staff Person,staff@example.edu,STF/001,false",
        "Foreign Student,foreign@example.edu,CSC/2022/099,false",
      ].join("\n"),
    });

    expect(report.valid).toBe(false);
    const codes = report.errors.map((error) => error.code);
    expect(codes.filter((code) => code === "IDENTITY_MISMATCH")).toHaveLength(3);
    expect(codes).toContain("STUDENT_DEACTIVATED");
    expect(codes).toContain("NOT_A_STUDENT");
    expect(codes).toContain("EMAIL_ALREADY_EXISTS");
    expect(await countsFor(tenant.institutionId)).toEqual(before);
  });

  it("guardian inconsistency rejects the batch; consistent under-18 row imports", async () => {
    const { tenant, command } = await seedScope("BULK5");
    const bad = await service.bulkImportStudents({
      ...command,
      dryRun: false,
      csvText: [
        HEADER_G,
        "Young One,young@example.edu,CSC/2022/040,true,,,",
        "Adult One,adult@example.edu,CSC/2022/041,false,Mama,mama@example.edu,VERIFIED",
      ].join("\n"),
    });
    expect(bad.valid).toBe(false);
    expect(bad.errors.map((error) => error.code)).toContain(
      "GUARDIAN_INCONSISTENT",
    );
    expect((await countsFor(tenant.institutionId)).registrations).toBe("0");

    const good = await service.bulkImportStudents({
      ...command,
      dryRun: false,
      csvText: [
        HEADER_G,
        "Young One,young@example.edu,CSC/2022/040,true,Mama Young,mama@example.edu,PENDING_VERIFICATION",
      ].join("\n"),
    });
    expect(good.valid).toBe(true);
    const user = await sql.query<{ is_under_18: boolean; guardian_name: string }>(
      `SELECT is_under_18, guardian_name FROM users WHERE id = $1`,
      [good.created_user_ids[0]],
    );
    expect(firstRow(user.rows)).toMatchObject({
      is_under_18: true,
      guardian_name: "Mama Young",
    });
  });

  it("capacity counts only new users, for the whole batch", async () => {
    // Admin + coordinator already counted (2); limit 3 leaves room for 1.
    const { tenant, command } = await seedScope("BULK6", {
      contractedMaxUsers: 3,
    });
    await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/050",
      email: "counted@example.edu",
    });
    // counted is now 3 (admin, coordinator, existing student): no room.
    const over = await service.bulkImportStudents({
      ...command,
      dryRun: true,
      csvText: [
        HEADER,
        "Counted Student,counted@example.edu,CSC/2022/050,false",
        "One New,one-new@example.edu,CSC/2022/051,false",
      ].join("\n"),
    });
    expect(over.valid).toBe(false);
    expect(over.capacity).toEqual({
      counted_users: 3,
      limit: 3,
      requested_users: 1,
    });
    expect(over.errors.map((error) => error.code)).toContain(
      "CAPACITY_EXCEEDED",
    );

    // Existing-only file fits at the boundary.
    const fits = await service.bulkImportStudents({
      ...command,
      dryRun: false,
      csvText: [HEADER, "Counted Student,counted@example.edu,CSC/2022/050,false"].join(
        "\n",
      ),
    });
    expect(fits.valid).toBe(true);
    expect(fits.capacity.requested_users).toBe(0);
    expect((await countsFor(tenant.institutionId)).registrations).toBe("1");
  });

  it("closed session, archived programme and revoked appointment deny dry-run and confirm", async () => {
    const csvText = [HEADER, "New Student,new@example.edu,CSC/2022/060,false"].join(
      "\n",
    );
    const closed = await seedScope("BULK7", { sessionStatus: "CLOSED" });
    await expectAppError(
      service.bulkImportStudents({ ...closed.command, dryRun: true, csvText }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
    await expectAppError(
      service.bulkImportStudents({ ...closed.command, dryRun: false, csvText }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );

    const archived = await seedScope("BULK8", { programmeStatus: "ARCHIVED" });
    await expectAppError(
      service.bulkImportStudents({ ...archived.command, dryRun: false, csvText }),
      "PROGRAMME_ARCHIVED",
      409,
    );

    const revoked = await seedScope("BULK9", { appointmentStatus: "ARCHIVED" });
    await expectAppError(
      service.bulkImportStudents({ ...revoked.command, dryRun: false, csvText }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });

  it("same student may be imported into another cohort (FR-060 scope)", async () => {
    const first = await seedScope("BULK10");
    const studentId = await seedStudent(first.tenant, "STU", {
      institutionalId: "CSC/2022/070",
      email: "multi@example.edu",
    });
    await service.registerStudent({
      ...first.command,
      body: { student_user_id: studentId },
    });
    const secondSession = await seedSession(first.tenant, "ACTIVE");
    const secondCommand = await seedCoordinator(
      first.tenant,
      first.programmeId,
      secondSession,
    );
    const report = await service.bulkImportStudents({
      ...secondCommand,
      dryRun: false,
      csvText: [HEADER, "Multi Student,multi@example.edu,CSC/2022/070,false"].join(
        "\n",
      ),
    });
    expect(report.valid).toBe(true);
    expect(report.existing_student_rows).toBe(1);
  });
});
