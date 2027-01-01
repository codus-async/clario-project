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

describe("register existing student (FR-059–FR-061, AC-F19-01)", () => {
  it("registers an ACTIVE student with status, notification and audit; no new user", async () => {
    const { tenant, programmeId, sessionId, command } = await seedScope("REG1");
    const studentId = await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/045",
      fullName: "Adaeze Okafor",
    });
    const usersBefore = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM users WHERE institution_id = $1`,
      [tenant.institutionId],
    );

    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });

    expect(registered).toMatchObject({
      institution_id: tenant.institutionId,
      programme_id: programmeId,
      academic_session_id: sessionId,
      student_user_id: studentId,
      full_name: "Adaeze Okafor",
      matriculation_number: "CSC/2022/045",
      cohort_status: "REGISTERED_AWAITING_TOPIC",
      arrangement_type: "UNASSIGNED",
      project_id: null,
      group_id: null,
      group_code: null,
      is_designated_submitter: false,
      assigned_supervisor_name: null,
      student_account_status: "ACTIVE",
      registered_by_coordinator_id: command.coordinatorId,
    });
    const usersAfter = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM users WHERE institution_id = $1`,
      [tenant.institutionId],
    );
    expect(usersAfter.rows[0]?.count).toBe(usersBefore.rows[0]?.count);

    const events = await outboxEventsFor(registered.id);
    expect(events.map((row) => row.event_type)).toEqual([
      "COHORT_REGISTRATION_NOTIFICATION",
    ]);
    expect(events[0]?.payload_jsonb).toMatchObject({
      matriculation_number: "CSC/2022/045",
      full_name: "Adaeze Okafor",
    });
    expect(await auditCodesFor(registered.id)).toEqual([
      "COHORT_REGISTRATION_CREATED",
    ]);
    // No invitation for an existing account.
    expect(await outboxEventsFor(studentId)).toEqual([]);
  });

  it("registers an INVITED student (decision 15) but rejects DEACTIVATED and non-students", async () => {
    const { tenant, command } = await seedScope("REG2");
    const invitedId = await seedStudent(tenant, "INV", { status: "INVITED" });
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: invitedId },
    });
    expect(registered.student_account_status).toBe("INVITED");

    const deactivatedId = await seedStudent(tenant, "DEA", {
      status: "DEACTIVATED",
    });
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: deactivatedId },
      }),
      "VALIDATION_ERROR",
      400,
      "student_user_id",
    );

    const supervisorId = await seedUser(tenant.institutionId, "SUP");
    await seedRole(tenant, supervisorId, "PROJECT_SUPERVISOR");
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: supervisorId },
      }),
      "VALIDATION_ERROR",
      400,
      "student_user_id",
    );
  });

  it("rejects cross-tenant and unknown users", async () => {
    const { command } = await seedScope("REG3");
    const other = await seedTenant("REG3X");
    const foreignStudentId = await seedStudent(other, "FOR");
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: foreignStudentId },
      }),
      "VALIDATION_ERROR",
      400,
      "student_user_id",
    );
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: "11111111-1111-4111-8111-111111111111" },
      }),
      "VALIDATION_ERROR",
      400,
      "student_user_id",
    );
  });

  it("rejects duplicate registration and duplicate matriculation in the cohort (AC-F19-02)", async () => {
    const { tenant, programmeId, sessionId, command } = await seedScope("REG4");
    const studentId = await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/100",
    });
    await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: studentId },
      }),
      "VALIDATION_ERROR",
      400,
      "student_user_id",
    );

    // A second student whose institutional ID matches a matriculation
    // already in the cohort (registration seeded directly, as a PATCH in
    // another scope could produce) is rejected on the matriculation.
    const secondId = await seedStudent(tenant, "ST2", {
      institutionalId: "CSC/2022/101",
    });
    const thirdId = await seedStudent(tenant, "ST3", {
      institutionalId: "CSC/2022/102",
    });
    await sql.query(
      `INSERT INTO student_project_registrations
         (institution_id, programme_id, academic_session_id, student_user_id,
          matriculation_number, registered_by_coordinator_id)
       VALUES ($1, $2, $3, $4, 'CSC/2022/101', $5)`,
      [
        tenant.institutionId,
        programmeId,
        sessionId,
        thirdId,
        command.coordinatorId,
      ],
    );
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: secondId },
      }),
      "VALIDATION_ERROR",
      400,
      "matriculation_number",
    );
  });

  it("allows the same student in a different session (OD-03)", async () => {
    const { tenant, programmeId, command } = await seedScope("REG5");
    const studentId = await seedStudent(tenant, "STU");
    await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });

    const nextSessionId = await seedSession(tenant, "UPCOMING");
    const nextCommand = await seedCoordinator(
      tenant,
      programmeId,
      nextSessionId,
    );
    const registered = await service.registerStudent({
      ...nextCommand,
      body: { student_user_id: studentId },
    });
    expect(registered.academic_session_id).toBe(nextSessionId);
  });
});

describe("register new student (FR-059, FR-039)", () => {
  it("creates the INVITED student, role, invitation, notification and audits atomically", async () => {
    const { tenant, departmentId, command } = await seedScope("NEW1");

    const registered = await service.registerStudent({
      ...command,
      body: {
        full_name: "Bola Adeyemi",
        email: "bola.adeyemi@example.edu",
        matriculation_number: "CSC/2022/200",
        is_under_18: true,
        guardian_name: "Funke Adeyemi",
        guardian_email: "funke@example.com",
      },
    });

    expect(registered).toMatchObject({
      full_name: "Bola Adeyemi",
      email: "bola.adeyemi@example.edu",
      matriculation_number: "CSC/2022/200",
      cohort_status: "REGISTERED_AWAITING_TOPIC",
      student_account_status: "INVITED",
    });
    const user = await sql.query<{
      primary_department_id: string;
      institutional_id_number: string;
      is_under_18: boolean;
      guardian_consent_status: string;
      invitation_token_hash: string | null;
    }>(
      `SELECT primary_department_id, institutional_id_number, is_under_18,
              guardian_consent_status, invitation_token_hash
         FROM users WHERE id = $1`,
      [registered.student_user_id],
    );
    expect(user.rows[0]).toMatchObject({
      primary_department_id: departmentId,
      institutional_id_number: "CSC/2022/200",
      is_under_18: true,
      guardian_consent_status: "PENDING_VERIFICATION",
    });
    expect(user.rows[0]?.invitation_token_hash).not.toBeNull();

    const roles = await sql.query<{ role_code: string }>(
      `SELECT role_code FROM user_role_assignments
        WHERE user_id = $1 AND status = 'ACTIVE'`,
      [registered.student_user_id],
    );
    expect(roles.rows.map((row) => row.role_code)).toEqual(["STUDENT"]);

    expect(
      (await outboxEventsFor(registered.student_user_id)).map(
        (row) => row.event_type,
      ),
    ).toEqual(["INSTITUTIONAL_USER_INVITATION"]);
    expect(
      (await outboxEventsFor(registered.id)).map((row) => row.event_type),
    ).toEqual(["COHORT_REGISTRATION_NOTIFICATION"]);
    expect(await auditCodesFor(registered.student_user_id)).toEqual([
      "INSTITUTIONAL_USER_CREATED",
    ]);
    expect(await auditCodesFor(registered.id)).toEqual([
      "COHORT_REGISTRATION_CREATED",
    ]);
    expect(tenant.institutionId).toBe(registered.institution_id);
  });

  it("enforces capacity on new-student creation; existing path consumes none", async () => {
    // Admin + coordinator + existing student = 3 counted users at limit 3.
    const { tenant, command } = await seedScope("NEW2", {
      contractedMaxUsers: 3,
    });
    const existingId = await seedStudent(tenant, "STU");

    await expectAppError(
      service.registerStudent({
        ...command,
        body: {
          full_name: "Over Capacity",
          email: "over.capacity@example.edu",
          matriculation_number: "CSC/2022/300",
          is_under_18: false,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "capacity",
    );
    // Nothing was created by the rejected attempt.
    const stray = await sql.query(
      `SELECT id FROM users WHERE email = 'over.capacity@example.edu'`,
    );
    expect(stray.rows).toEqual([]);

    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: existingId },
    });
    expect(registered.student_user_id).toBe(existingId);
  });

  it("rejects global email duplicates, matriculation duplicates and guardian inconsistency", async () => {
    const { tenant, command } = await seedScope("NEW3");
    const other = await seedTenant("NEW3X");
    await seedUser(other.institutionId, "EXT", {
      email: "shared@example.edu",
    });
    await seedStudent(tenant, "STU", { institutionalId: "CSC/2022/400" });

    await expectAppError(
      service.registerStudent({
        ...command,
        body: {
          full_name: "Shared Email",
          email: "SHARED@example.edu",
          matriculation_number: "CSC/2022/401",
          is_under_18: false,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "email",
    );
    await expectAppError(
      service.registerStudent({
        ...command,
        body: {
          full_name: "Duplicate Matric",
          email: "duplicate.matric@example.edu",
          matriculation_number: "csc/2022/400",
          is_under_18: false,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "matriculation_number",
    );
    await expectAppError(
      service.registerStudent({
        ...command,
        body: {
          full_name: "Guardian Mixup",
          email: "guardian.mixup@example.edu",
          matriculation_number: "CSC/2022/402",
          is_under_18: false,
          guardian_name: "Should Not Record",
        },
      }),
      "VALIDATION_ERROR",
      400,
      "guardian_name",
    );
  });
});

describe("scope and write guard (BR-03, AC-F12-03, AC-F19-03)", () => {
  it("CLOSED session: writes denied 409, roster still readable", async () => {
    const { tenant, command } = await seedScope("GRD1", {
      sessionStatus: "CLOSED",
    });
    const studentId = await seedStudent(tenant, "STU");
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: studentId },
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
    const roster = await service.listStudents({ ...command, query: listQuery() });
    expect(roster.items).toEqual([]);
  });

  it("archived programme: writes denied 409", async () => {
    const { tenant, command } = await seedScope("GRD2", {
      programmeStatus: "ARCHIVED",
    });
    const studentId = await seedStudent(tenant, "STU");
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: studentId },
      }),
      "PROGRAMME_ARCHIVED",
      409,
    );
  });

  it("UPCOMING session is writable (decision 5)", async () => {
    const { tenant, command } = await seedScope("GRD3", {
      sessionStatus: "UPCOMING",
    });
    const studentId = await seedStudent(tenant, "STU");
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });
    expect(registered.cohort_status).toBe("REGISTERED_AWAITING_TOPIC");
  });

  it("revoked appointment and mismatched appointment context fail closed 403", async () => {
    const { tenant, command } = await seedScope("GRD4", {
      appointmentStatus: "ARCHIVED",
    });
    const studentId = await seedStudent(tenant, "STU");
    await expectAppError(
      service.registerStudent({
        ...command,
        body: { student_user_id: studentId },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    const active = await seedScope("GRD5");
    await expectAppError(
      service.listStudents({
        ...active.command,
        appointmentId: command.appointmentId,
        query: listQuery(),
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });

  it("another programme's coordinator sees an empty roster and 404s on patch/remove", async () => {
    const { tenant, sessionId, command } = await seedScope("GRD6");
    const studentId = await seedStudent(tenant, "STU");
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });

    const { programmeId: otherProgrammeId } = await seedHierarchy(
      tenant,
      "INS",
    );
    const otherCommand = await seedCoordinator(
      tenant,
      otherProgrammeId,
      sessionId,
    );
    const roster = await service.listStudents({
      ...otherCommand,
      query: listQuery(),
    });
    expect(roster.items).toEqual([]);
    await expectAppError(
      service.updateStudent({
        ...otherCommand,
        registrationId: registered.id,
        body: { matriculation_number: "INS/2022/001" },
      }),
      "RESOURCE_NOT_FOUND",
      404,
    );
    await expectAppError(
      service.removeStudent({
        ...otherCommand,
        registrationId: registered.id,
      }),
      "RESOURCE_NOT_FOUND",
      404,
    );
  });
});

describe("roster search, filters and pagination (FR-062)", () => {
  it("searches by name/email/matriculation and filters by status and arrangement", async () => {
    const { tenant, command } = await seedScope("LST1");
    const adaId = await seedStudent(tenant, "ADA", {
      fullName: "Adaeze Okafor",
      email: "adaeze@example.edu",
      institutionalId: "CSC/2022/001",
    });
    const bolaId = await seedStudent(tenant, "BOL", {
      fullName: "Bola Adeyemi",
      email: "bola@example.edu",
      institutionalId: "CSC/2022/002",
    });
    await service.registerStudent({ ...command, body: { student_user_id: adaId } });
    await service.registerStudent({
      ...command,
      body: { student_user_id: bolaId },
    });

    const byName = await service.listStudents({
      ...command,
      query: listQuery({ search: "adaeze" }),
    });
    expect(byName.items.map((row) => row.matriculation_number)).toEqual([
      "CSC/2022/001",
    ]);
    const byMatric = await service.listStudents({
      ...command,
      query: listQuery({ search: "2022/002" }),
    });
    expect(byMatric.items.map((row) => row.full_name)).toEqual([
      "Bola Adeyemi",
    ]);
    const awaiting = await service.listStudents({
      ...command,
      query: listQuery({
        cohort_status: "REGISTERED_AWAITING_TOPIC",
        arrangement_type: "UNASSIGNED",
      }),
    });
    expect(awaiting.items).toHaveLength(2);
    const allocated = await service.listStudents({
      ...command,
      query: listQuery({ arrangement_type: "INDIVIDUAL" }),
    });
    expect(allocated.items).toEqual([]);
    const topic = await service.listStudents({
      ...command,
      query: listQuery({ topic_status: "APPROVED" }),
    });
    expect(topic.items).toEqual([]);
  });

  it("topic-status filter matches registrations whose project has such a proposal", async () => {
    const { tenant, programmeId, sessionId, command } = await seedScope("LST2");
    const studentId = await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/010",
    });
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });
    // Simulate Step 3/4 state directly: allocated project + submitted topic.
    const project = await sql.query<{ id: string }>(
      `INSERT INTO projects
         (institution_id, programme_id, academic_session_id, project_type)
       VALUES ($1, $2, $3, 'INDIVIDUAL') RETURNING id`,
      [tenant.institutionId, programmeId, sessionId],
    );
    const projectId = firstRow(project.rows).id;
    await sql.query(
      `UPDATE student_project_registrations
          SET project_id = $2, arrangement_type = 'INDIVIDUAL',
              cohort_status = 'TOPIC_PROPOSED'
        WHERE id = $1`,
      [registered.id, projectId],
    );
    await sql.query(
      `INSERT INTO topic_proposals
         (institution_id, programme_id, academic_session_id, project_id,
          proposed_title, problem_statement, objectives, methodology,
          submitted_by_user_id, status)
       VALUES ($1, $2, $3, $4, 'A Topic Title Here', $5, $6, 'Method',
               $7, 'SUBMITTED_AWAITING_SUPERVISOR')`,
      [
        tenant.institutionId,
        programmeId,
        sessionId,
        projectId,
        "Problem statement ".repeat(4),
        "Objectives ".repeat(3),
        studentId,
      ],
    );

    const submitted = await service.listStudents({
      ...command,
      query: listQuery({ topic_status: "SUBMITTED_AWAITING_SUPERVISOR" }),
    });
    expect(submitted.items.map((row) => row.id)).toEqual([registered.id]);
    expect(submitted.items[0]).toMatchObject({
      arrangement_type: "INDIVIDUAL",
      cohort_status: "TOPIC_PROPOSED",
      project_id: projectId,
    });
    const approved = await service.listStudents({
      ...command,
      query: listQuery({ topic_status: "APPROVED" }),
    });
    expect(approved.items).toEqual([]);
  });

  it("cursor-paginates in matriculation order", async () => {
    const { tenant, command } = await seedScope("LST3");
    for (const suffix of ["003", "001", "002"]) {
      const studentId = await seedStudent(tenant, "STU", {
        institutionalId: `CSC/2022/${suffix}`,
      });
      await service.registerStudent({
        ...command,
        body: { student_user_id: studentId },
      });
    }
    const firstPage = await service.listStudents({
      ...command,
      query: listQuery({ limit: 2 }),
    });
    expect(
      firstPage.items.map((row) => row.matriculation_number),
    ).toEqual(["CSC/2022/001", "CSC/2022/002"]);
    expect(firstPage.has_more).toBe(true);
    expect(firstPage.next_cursor).not.toBeNull();

    const secondPage = await service.listStudents({
      ...command,
      query: listQuery({ limit: 2, cursor: firstPage.next_cursor }),
    });
    expect(
      secondPage.items.map((row) => row.matriculation_number),
    ).toEqual(["CSC/2022/003"]);
    expect(secondPage.has_more).toBe(false);
    expect(secondPage.next_cursor).toBeNull();

    await expectAppError(
      service.listStudents({
        ...command,
        query: listQuery({
          cursor: "11111111-1111-4111-8111-111111111111",
        }),
      }),
      "VALIDATION_ERROR",
      400,
      "cursor",
    );
  });
});

describe("correct and remove (FR-062)", () => {
  it("PATCH corrects matriculation and syncs the institutional ID; no-op writes no audit", async () => {
    const { tenant, command } = await seedScope("FIX1");
    const studentId = await seedStudent(tenant, "STU", {
      institutionalId: "CSC/2022/050",
    });
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });

    const noop = await service.updateStudent({
      ...command,
      registrationId: registered.id,
      body: { matriculation_number: "csc/2022/050" },
    });
    expect(noop.matriculation_number).toBe("CSC/2022/050");
    expect(await auditCodesFor(registered.id)).toEqual([
      "COHORT_REGISTRATION_CREATED",
    ]);

    const updated = await service.updateStudent({
      ...command,
      registrationId: registered.id,
      body: { matriculation_number: "CSC/2022/051" },
    });
    expect(updated.matriculation_number).toBe("CSC/2022/051");
    const user = await sql.query<{ institutional_id_number: string }>(
      `SELECT institutional_id_number FROM users WHERE id = $1`,
      [studentId],
    );
    expect(user.rows[0]?.institutional_id_number).toBe("CSC/2022/051");
    expect(await auditCodesFor(registered.id)).toEqual([
      "COHORT_REGISTRATION_CREATED",
      "COHORT_REGISTRATION_UPDATED",
    ]);

    const otherId = await seedStudent(tenant, "OTH", {
      institutionalId: "CSC/2022/052",
    });
    await service.registerStudent({
      ...command,
      body: { student_user_id: otherId },
    });
    await expectAppError(
      service.updateStudent({
        ...command,
        registrationId: registered.id,
        body: { matriculation_number: "CSC/2022/052" },
      }),
      "VALIDATION_ERROR",
      400,
    );
  });

  it("removes an unallocated registration, keeps the user, allows re-registering", async () => {
    const { tenant, command } = await seedScope("FIX2");
    const studentId = await seedStudent(tenant, "STU");
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });

    const removed = await service.removeStudent({
      ...command,
      registrationId: registered.id,
    });
    expect(removed.id).toBe(registered.id);
    const remaining = await sql.query(
      `SELECT id FROM student_project_registrations WHERE id = $1`,
      [registered.id],
    );
    expect(remaining.rows).toEqual([]);
    const user = await sql.query(`SELECT id FROM users WHERE id = $1`, [
      studentId,
    ]);
    expect(user.rows).toHaveLength(1);
    expect(await auditCodesFor(registered.id)).toEqual([
      "COHORT_REGISTRATION_CREATED",
      "COHORT_REGISTRATION_REMOVED",
    ]);

    const again = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });
    expect(again.id).not.toBe(registered.id);
  });

  it("refuses to remove an allocated registration", async () => {
    const { tenant, programmeId, sessionId, command } = await seedScope("FIX3");
    const studentId = await seedStudent(tenant, "STU");
    const registered = await service.registerStudent({
      ...command,
      body: { student_user_id: studentId },
    });
    const project = await sql.query<{ id: string }>(
      `INSERT INTO projects
         (institution_id, programme_id, academic_session_id, project_type)
       VALUES ($1, $2, $3, 'INDIVIDUAL') RETURNING id`,
      [tenant.institutionId, programmeId, sessionId],
    );
    await sql.query(
      `UPDATE student_project_registrations
          SET project_id = $2, arrangement_type = 'INDIVIDUAL',
              cohort_status = 'ALLOCATED'
        WHERE id = $1`,
      [registered.id, firstRow(project.rows).id],
    );
    await expectAppError(
      service.removeStudent({ ...command, registrationId: registered.id }),
      "VALIDATION_ERROR",
      400,
      "registration_id",
    );
  });
});
