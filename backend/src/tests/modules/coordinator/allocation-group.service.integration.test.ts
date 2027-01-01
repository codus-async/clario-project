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
import { AllocationGroupService } from "../../../modules/coordinator/allocation-group.service.js";
import { CohortStudentService } from "../../../modules/coordinator/cohort-student.service.js";
import { InstitutionService } from "../../../modules/institution/institution.service.js";
import { updateProgrammeBodySchema } from "../../../modules/institution/schemas/institution-structure.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");
const JUSTIFICATION = "Coordinator adjustment approved before topic approval.";

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: AllocationGroupService;
let cohortService: CohortStudentService;
let institutionService: InstitutionService;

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

async function seedTenant(code: string): Promise<Tenant> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Allocation Contact', $3, 'ACTIVE') RETURNING id`,
    [
      `Allocation University ${code}`,
      code.slice(0, 20).toLowerCase(),
      `alloc-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const adminId = await seedUser(institutionId, "ADMIN");
  return { institutionId, adminId };
}

async function seedUser(
  institutionId: string,
  code: string,
  options: {
    status?: "ACTIVE" | "INVITED" | "DEACTIVATED";
    institutionalId?: string;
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
      options.institutionalId ?? `${tag}/001`,
      options.fullName ?? `User ${tag}`,
      `${tag.toLowerCase()}@example.edu`,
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

async function seedHierarchy(
  tenant: Tenant,
  programmeStatus: "ACTIVE" | "ARCHIVED" = "ACTIVE",
): Promise<{ departmentId: string; programmeId: string }> {
  const tag = uniq("CSC");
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
  coordinatorId: string;
}

async function seedCoordinator(
  tenant: Tenant,
  programmeId: string,
  sessionId: string,
  options: { appointmentStatus?: "ACTIVE" | "ARCHIVED" } = {},
): Promise<CoordinatorCommandBase> {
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

async function seedScope(
  code: string,
  options: {
    sessionStatus?: "UPCOMING" | "ACTIVE" | "CLOSED";
    programmeStatus?: "ACTIVE" | "ARCHIVED";
    appointmentStatus?: "ACTIVE" | "ARCHIVED";
  } = {},
) {
  const tenant = await seedTenant(code);
  const { departmentId, programmeId } = await seedHierarchy(
    tenant,
    options.programmeStatus ?? "ACTIVE",
  );
  const sessionId = await seedSession(tenant, options.sessionStatus ?? "ACTIVE");
  const command = await seedCoordinator(tenant, programmeId, sessionId, options);
  return { tenant, departmentId, programmeId, sessionId, command };
}

type Scope = Awaited<ReturnType<typeof seedScope>>;

/** Seeds a STUDENT user + cohort registration directly (F-19 output). */
async function seedRegistration(
  scope: Scope,
  matriculation: string,
  options: { status?: "ACTIVE" | "INVITED" | "DEACTIVATED" } = {},
): Promise<{ userId: string; registrationId: string }> {
  const userId = await seedUser(scope.tenant.institutionId, "STU", {
    institutionalId: matriculation,
    fullName: `Student ${matriculation}`,
    ...(options.status !== undefined ? { status: options.status } : {}),
  });
  await seedRole(scope.tenant, userId, "STUDENT");
  const registration = await sql.query<{ id: string }>(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      scope.tenant.institutionId,
      scope.programmeId,
      scope.sessionId,
      userId,
      matriculation,
      scope.command.coordinatorId,
    ],
  );
  return { userId, registrationId: firstRow(registration.rows).id };
}

async function auditRowsFor(targetEntityId: string) {
  const rows = await sql.query<{
    action_code: string;
    justification_reason: string | null;
    project_id: string | null;
  }>(
    `SELECT action_code, justification_reason, project_id FROM audit_logs
      WHERE target_entity_id = $1 ORDER BY sequence_num ASC`,
    [targetEntityId],
  );
  return rows.rows;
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
  const dependencies = {
    prisma: db,
    runInTenantTransaction,
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(TEST_CIPHER_KEY),
  };
  service = new AllocationGroupService({ dependencies });
  cohortService = new CohortStudentService({ dependencies });
  institutionService = new InstitutionService({
    dependencies: {
      ...dependencies,
      payloadCipher: { encrypt: () => "unused" },
      sessionStore: { delete: async () => undefined },
      loginProtection: { recordSuccess: async () => undefined },
      passwordResetTokenTtlMinutes: 60,
    },
  });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("individual allocation (FR-070/FR-071, AC-F21-01/02)", () => {
  it("allocates an INDIVIDUAL shell, audits, populates roster fields; double allocation rejected", async () => {
    const scope = await seedScope("IND1");
    const a = await seedRegistration(scope, "CSC/001");
    const b = await seedRegistration(scope, "CSC/002");
    const c = await seedRegistration(scope, "CSC/003");

    const allocated = await service.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    expect(allocated).toMatchObject({
      programme_id: scope.programmeId,
      academic_session_id: scope.sessionId,
      project_type: "INDIVIDUAL",
      lifecycle_status: "TOPIC_PROPOSAL",
      student_registration_id: a.registrationId,
      arrangement_type: "INDIVIDUAL",
      cohort_status: "ALLOCATED",
    });
    const audits = await auditRowsFor(allocated.project_id);
    expect(audits.map((row) => row.action_code)).toEqual([
      "INDIVIDUAL_PROJECT_ALLOCATED",
    ]);
    expect(audits[0]?.project_id).toBe(allocated.project_id);
    // No spec'd individual-allocation notification event: audit only.
    expect(await outboxEventsFor(allocated.project_id)).toEqual([]);

    // Roster fields now populated (FR-073).
    const roster = await cohortService.listStudents({
      ...scope.command,
      query: { limit: 50 },
    });
    const rowA = roster.items.find((item) => item.id === a.registrationId);
    expect(rowA).toMatchObject({
      arrangement_type: "INDIVIDUAL",
      cohort_status: "ALLOCATED",
      project_id: allocated.project_id,
      group_id: null,
      group_code: null,
      is_designated_submitter: false,
    });

    // AC-F21-02: second individual allocation and group inclusion both fail.
    await expectAppError(
      service.allocateIndividual({
        ...scope.command,
        body: { student_registration_id: a.registrationId },
      }),
      "VALIDATION_ERROR",
      400,
      "student_registration_id",
    );
    await expectAppError(
      service.createGroup({
        ...scope.command,
        body: {
          group_code: "GRP-DOUBLE",
          member_student_registration_ids: [
            a.registrationId,
            b.registrationId,
            c.registrationId,
          ],
          designated_submitter_registration_ids: [b.registrationId],
        },
      }),
      "VALIDATION_ERROR",
      400,
      "member_student_registration_ids",
    );
    const projects = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM projects WHERE institution_id = $1`,
      [scope.tenant.institutionId],
    );
    expect(projects.rows[0]?.count).toBe("1");
  });

  it("rejects DEACTIVATED students and cross-scope registrations (404)", async () => {
    const scope = await seedScope("IND2");
    const other = await seedScope("IND3");
    const deactivated = await seedRegistration(scope, "CSC/010", {
      status: "DEACTIVATED",
    });
    const foreign = await seedRegistration(other, "CSC/011");

    await expectAppError(
      service.allocateIndividual({
        ...scope.command,
        body: { student_registration_id: deactivated.registrationId },
      }),
      "VALIDATION_ERROR",
      400,
      "student_registration_id",
    );
    await expectAppError(
      service.allocateIndividual({
        ...scope.command,
        body: { student_registration_id: foreign.registrationId },
      }),
      "RESOURCE_NOT_FOUND",
      404,
    );
  });
});

describe("group creation and roster (FR-074–FR-076, AC-F22-01)", () => {
  it("creates GROUP project + roster, notifies members, audits; list/search/pagination", async () => {
    const scope = await seedScope("GRP1");
    const a = await seedRegistration(scope, "CSC/103");
    const b = await seedRegistration(scope, "CSC/101");
    const c = await seedRegistration(scope, "CSC/102");

    const group = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [
          a.registrationId,
          b.registrationId,
          c.registrationId,
        ],
        designated_submitter_registration_ids: [b.registrationId],
      },
    });
    expect(group).toMatchObject({
      group_code: "CSC-GRP-01",
      project_type: "GROUP",
      member_count: 3,
      designated_submitter_registration_id: b.registrationId,
      topic_status: null,
      assigned_supervisor_name: null,
    });
    // Roster ordered by matriculation; submitter badge on B only.
    expect(group.members.map((m) => m.matriculation_number)).toEqual([
      "CSC/101",
      "CSC/102",
      "CSC/103",
    ]);
    expect(
      group.members.filter((m) => m.is_designated_submitter),
    ).toHaveLength(1);
    expect(group.members[0]?.email).toContain("@example.edu");

    const events = await outboxEventsFor(group.id);
    expect(events.map((row) => row.event_type)).toEqual([
      "PROJECT_GROUP_ASSIGNMENT_NOTIFICATION",
      "PROJECT_GROUP_ASSIGNMENT_NOTIFICATION",
      "PROJECT_GROUP_ASSIGNMENT_NOTIFICATION",
    ]);
    expect(events[0]?.payload_jsonb).toMatchObject({
      group_code: "CSC-GRP-01",
    });
    expect(
      (await auditRowsFor(group.id)).map((row) => row.action_code),
    ).toEqual(["PROJECT_GROUP_CREATED"]);

    // Cohort roster group fields populated.
    const roster = await cohortService.listStudents({
      ...scope.command,
      query: { limit: 50 },
    });
    const rowB = roster.items.find((item) => item.id === b.registrationId);
    expect(rowB).toMatchObject({
      arrangement_type: "GROUP",
      group_id: group.id,
      group_code: "CSC-GRP-01",
      is_designated_submitter: true,
      project_id: group.project_id,
    });

    // Second group + list search/pagination.
    const d = await seedRegistration(scope, "CSC/104");
    const e = await seedRegistration(scope, "CSC/105");
    await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-02",
        member_student_registration_ids: [d.registrationId, e.registrationId],
        designated_submitter_registration_ids: [d.registrationId],
      },
    });
    const page1 = await service.listGroups({
      ...scope.command,
      query: { limit: 1 },
    });
    expect(page1.items.map((item) => item.group_code)).toEqual(["CSC-GRP-01"]);
    expect(page1.has_more).toBe(true);
    const page2 = await service.listGroups({
      ...scope.command,
      query: { limit: 1, cursor: page1.next_cursor ?? undefined },
    });
    expect(page2.items.map((item) => item.group_code)).toEqual(["CSC-GRP-02"]);
    const searched = await service.listGroups({
      ...scope.command,
      query: { limit: 10, search: "grp-02" },
    });
    expect(searched.items).toHaveLength(1);

    const fetched = await service.getGroup({
      ...scope.command,
      groupId: group.id,
    });
    expect(fetched.member_count).toBe(3);
  });

  it("rejects duplicate group code (case-insensitive) and cross-scope group/member", async () => {
    const scope = await seedScope("GRP2");
    const other = await seedScope("GRP3");
    const a = await seedRegistration(scope, "CSC/201");
    const b = await seedRegistration(scope, "CSC/202");
    const group = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [a.registrationId, b.registrationId],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });
    const c = await seedRegistration(scope, "CSC/203");
    const d = await seedRegistration(scope, "CSC/204");
    await expectAppError(
      service.createGroup({
        ...scope.command,
        body: {
          group_code: "csc-grp-01",
          member_student_registration_ids: [c.registrationId, d.registrationId],
          designated_submitter_registration_ids: [c.registrationId],
        },
      }),
      "VALIDATION_ERROR",
      400,
      "group_code",
    );
    await expectAppError(
      service.getGroup({ ...other.command, groupId: group.id }),
      "RESOURCE_NOT_FOUND",
      404,
    );
    const foreign = await seedRegistration(other, "CSC/205");
    await expectAppError(
      service.createGroup({
        ...scope.command,
        body: {
          group_code: "CSC-GRP-09",
          member_student_registration_ids: [
            c.registrationId,
            foreign.registrationId,
          ],
          designated_submitter_registration_ids: [c.registrationId],
        },
      }),
      "RESOURCE_NOT_FOUND",
      404,
    );
  });

  it("roster visible to member, assigned supervisor, coordinator; denied to others (FR-076)", async () => {
    const scope = await seedScope("GRP4");
    const a = await seedRegistration(scope, "CSC/301");
    const b = await seedRegistration(scope, "CSC/302");
    const outsider = await seedRegistration(scope, "CSC/303");
    const group = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [a.registrationId, b.registrationId],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });

    const studentCommand = (userId: string) => ({
      institutionId: scope.tenant.institutionId,
      tenantContext: {
        institutionId: scope.tenant.institutionId,
        isPlatformAdmin: false,
        activeRole: RoleCode.STUDENT,
        coordinatorAppointmentId: null,
      } satisfies TenantContext,
      actor: { userId, activeRole: RoleCode.STUDENT, ip: "203.0.113.9" },
      appointmentId: null,
      projectId: group.project_id,
    });

    const asMember = await service.getProjectGroup(studentCommand(b.userId));
    expect(asMember.member_count).toBe(2);
    await expectAppError(
      service.getProjectGroup(studentCommand(outsider.userId)),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    // Assigned supervisor via ACTIVE supervision history.
    const supervisorId = await seedUser(scope.tenant.institutionId, "SUP");
    await seedRole(scope.tenant, supervisorId, "PROJECT_SUPERVISOR");
    const supervisorRecord = await sql.query<{ id: string }>(
      `INSERT INTO supervisor_records
         (institution_id, user_id, primary_department_id, academic_title)
       VALUES ($1, $2, $3, 'Dr.') RETURNING id`,
      [scope.tenant.institutionId, supervisorId, scope.departmentId],
    );
    await sql.query(
      `INSERT INTO project_supervision_history
         (institution_id, programme_id, academic_session_id, project_id,
          supervisor_user_id, supervisor_record_id, assignment_status,
          assigned_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7)`,
      [
        scope.tenant.institutionId,
        scope.programmeId,
        scope.sessionId,
        group.project_id,
        supervisorId,
        firstRow(supervisorRecord.rows).id,
        scope.command.coordinatorId,
      ],
    );
    const asSupervisor = await service.getProjectGroup({
      institutionId: scope.tenant.institutionId,
      tenantContext: {
        institutionId: scope.tenant.institutionId,
        isPlatformAdmin: false,
        activeRole: RoleCode.PROJECT_SUPERVISOR,
        coordinatorAppointmentId: null,
      },
      actor: {
        userId: supervisorId,
        activeRole: RoleCode.PROJECT_SUPERVISOR,
        ip: "203.0.113.9",
      },
      appointmentId: null,
      projectId: group.project_id,
    });
    expect(asSupervisor.assigned_supervisor_name).toContain("User SUP");

    const asCoordinator = await service.getProjectGroup({
      institutionId: scope.tenant.institutionId,
      tenantContext: scope.command.tenantContext,
      actor: scope.command.actor,
      appointmentId: scope.command.appointmentId,
      projectId: group.project_id,
    });
    expect(asCoordinator.id).toBe(group.id);

    // IA context denied even at service level (PEP blocks earlier).
    await expectAppError(
      service.getProjectGroup({
        institutionId: scope.tenant.institutionId,
        tenantContext: {
          institutionId: scope.tenant.institutionId,
          isPlatformAdmin: false,
          activeRole: RoleCode.INSTITUTIONAL_ADMIN,
          coordinatorAppointmentId: null,
        },
        actor: {
          userId: scope.tenant.adminId,
          activeRole: RoleCode.INSTITUTIONAL_ADMIN,
          ip: "203.0.113.9",
        },
        appointmentId: null,
        projectId: group.project_id,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });
});

describe("designated submitter (FR-078, BR-08, AC-F23-03)", () => {
  it("transfers atomically with audit + notifications; same-submitter is a no-op", async () => {
    const scope = await seedScope("SUB1");
    const a = await seedRegistration(scope, "CSC/401");
    const b = await seedRegistration(scope, "CSC/402");
    const outsider = await seedRegistration(scope, "CSC/403");
    const group = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [a.registrationId, b.registrationId],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });

    const updated = await service.updateGroupSubmitter({
      ...scope.command,
      groupId: group.id,
      body: { designated_submitter_registration_ids: [b.registrationId] },
    });
    expect(updated.designated_submitter_registration_id).toBe(
      b.registrationId,
    );
    expect(
      updated.members.filter((m) => m.is_designated_submitter),
    ).toHaveLength(1);

    const events = await outboxEventsFor(group.id);
    const submitterEvents = events.filter(
      (row) => row.event_type === "PROJECT_GROUP_SUBMITTER_NOTIFICATION",
    );
    expect(submitterEvents).toHaveLength(2);
    expect(
      submitterEvents.map((row) => row.payload_jsonb["is_designated_submitter"]),
    ).toEqual([false, true]);
    expect(
      (await auditRowsFor(group.id)).map((row) => row.action_code),
    ).toEqual(["PROJECT_GROUP_CREATED", "PROJECT_GROUP_SUBMITTER_UPDATED"]);

    // Non-member target rejected; same submitter no-op writes nothing.
    await expectAppError(
      service.updateGroupSubmitter({
        ...scope.command,
        groupId: group.id,
        body: {
          designated_submitter_registration_ids: [outsider.registrationId],
        },
      }),
      "VALIDATION_ERROR",
      400,
      "designated_submitter_registration_ids",
    );
    const auditCountBefore = (await auditRowsFor(group.id)).length;
    const noop = await service.updateGroupSubmitter({
      ...scope.command,
      groupId: group.id,
      body: { designated_submitter_registration_ids: [b.registrationId] },
    });
    expect(noop.designated_submitter_registration_id).toBe(b.registrationId);
    expect((await auditRowsFor(group.id)).length).toBe(auditCountBefore);
  });
});

describe("membership adjustment (FR-077, OD-01)", () => {
  it("add/remove/transfer before topic approval, audited with justification", async () => {
    const scope = await seedScope("MEM1");
    const a = await seedRegistration(scope, "CSC/501");
    const b = await seedRegistration(scope, "CSC/502");
    const c = await seedRegistration(scope, "CSC/503");
    const d = await seedRegistration(scope, "CSC/504");
    const e = await seedRegistration(scope, "CSC/505");
    const group1 = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [
          a.registrationId,
          b.registrationId,
          c.registrationId,
        ],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });
    const group2 = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-02",
        member_student_registration_ids: [d.registrationId, e.registrationId],
        designated_submitter_registration_ids: [d.registrationId],
      },
    });

    // Add an unallocated student.
    const f = await seedRegistration(scope, "CSC/506");
    const afterAdd = await service.addGroupMember({
      ...scope.command,
      groupId: group2.id,
      body: {
        student_registration_id: f.registrationId,
        justification: JUSTIFICATION,
      },
    });
    expect(afterAdd.member_count).toBe(3);

    // Removing the submitter without a replacement is rejected.
    await expectAppError(
      service.removeGroupMember({
        ...scope.command,
        groupId: group1.id,
        registrationId: a.registrationId,
        body: { justification: JUSTIFICATION },
      }),
      "VALIDATION_ERROR",
      400,
      "replacement_submitter_registration_id",
    );
    // With a replacement it succeeds; A returns to unallocated.
    const afterRemove = await service.removeGroupMember({
      ...scope.command,
      groupId: group1.id,
      registrationId: a.registrationId,
      body: {
        justification: JUSTIFICATION,
        replacement_submitter_registration_id: b.registrationId,
      },
    });
    expect(afterRemove.member_count).toBe(2);
    expect(afterRemove.designated_submitter_registration_id).toBe(
      b.registrationId,
    );
    const roster = await cohortService.listStudents({
      ...scope.command,
      query: { limit: 50 },
    });
    expect(
      roster.items.find((item) => item.id === a.registrationId),
    ).toMatchObject({
      arrangement_type: "UNASSIGNED",
      cohort_status: "REGISTERED_AWAITING_TOPIC",
      project_id: null,
      group_id: null,
    });

    // Below-minimum removal rejected (group1 now has 2).
    await expectAppError(
      service.removeGroupMember({
        ...scope.command,
        groupId: group1.id,
        registrationId: c.registrationId,
        body: { justification: JUSTIFICATION },
      }),
      "VALIDATION_ERROR",
      400,
      "registration_id",
    );

    // Re-adding A reactivates the archived member row (no duplicate).
    const afterReAdd = await service.addGroupMember({
      ...scope.command,
      groupId: group1.id,
      body: {
        student_registration_id: a.registrationId,
        justification: JUSTIFICATION,
      },
    });
    expect(afterReAdd.member_count).toBe(3);
    const memberRows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM project_group_members
        WHERE student_registration_id = $1`,
      [a.registrationId],
    );
    expect(memberRows.rows[0]?.count).toBe("1");

    // Transfer C from group1 to group2 (non-submitter).
    const afterTransfer = await service.transferGroupMember({
      ...scope.command,
      groupId: group1.id,
      registrationId: c.registrationId,
      body: {
        target_group_id: group2.id,
        justification: JUSTIFICATION,
      },
    });
    expect(afterTransfer.member_count).toBe(2);
    const target = await service.getGroup({
      ...scope.command,
      groupId: group2.id,
    });
    expect(target.member_count).toBe(4);
    expect(
      target.members.find(
        (m) => m.student_registration_id === c.registrationId,
      )?.is_designated_submitter,
    ).toBe(false);
    expect(target.designated_submitter_registration_id).toBe(
      d.registrationId,
    );

    // Audit: membership adjustments carry the justification, both groups.
    const group1Audits = await auditRowsFor(group1.id);
    const adjustments = group1Audits.filter(
      (row) => row.action_code === "PROJECT_GROUP_MEMBERSHIP_ADJUSTED",
    );
    expect(adjustments.length).toBeGreaterThanOrEqual(3);
    expect(
      adjustments.every((row) => row.justification_reason === JUSTIFICATION),
    ).toBe(true);
    const group2Adjustments = (await auditRowsFor(group2.id)).filter(
      (row) => row.action_code === "PROJECT_GROUP_MEMBERSHIP_ADJUSTED",
    );
    expect(group2Adjustments.length).toBeGreaterThanOrEqual(2);

    // Membership notifications queued for affected students.
    const group2Events = await outboxEventsFor(group2.id);
    expect(
      group2Events.some(
        (row) =>
          row.event_type === "PROJECT_GROUP_MEMBERSHIP_NOTIFICATION" &&
          row.payload_jsonb["change_kind"] === "ADDED",
      ),
    ).toBe(true);
  });

  it("blocks adjustment after topic approval (OD-01 cut-off)", async () => {
    const scope = await seedScope("MEM2");
    const a = await seedRegistration(scope, "CSC/601");
    const b = await seedRegistration(scope, "CSC/602");
    const c = await seedRegistration(scope, "CSC/603");
    const group = await service.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [
          a.registrationId,
          b.registrationId,
          c.registrationId,
        ],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });
    await sql.query(
      `INSERT INTO topic_proposals
         (institution_id, programme_id, academic_session_id, project_id,
          proposed_title, problem_statement, objectives, methodology,
          submitted_by_user_id, status)
       VALUES ($1, $2, $3, $4, 'Approved topic title here',
               'Problem statement that is long enough for the check constraint.',
               'Objectives that are long enough.', 'Methodology text.',
               $5, 'APPROVED')`,
      [
        scope.tenant.institutionId,
        scope.programmeId,
        scope.sessionId,
        group.project_id,
        a.userId,
      ],
    );
    const d = await seedRegistration(scope, "CSC/604");
    await expectAppError(
      service.addGroupMember({
        ...scope.command,
        groupId: group.id,
        body: {
          student_registration_id: d.registrationId,
          justification: JUSTIFICATION,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "group_id",
    );
    await expectAppError(
      service.removeGroupMember({
        ...scope.command,
        groupId: group.id,
        registrationId: c.registrationId,
        body: { justification: JUSTIFICATION },
      }),
      "VALIDATION_ERROR",
      400,
      "group_id",
    );
    // Topic status derived on the group wire.
    const fetched = await service.getGroup({
      ...scope.command,
      groupId: group.id,
    });
    expect(fetched.topic_status).toBe("APPROVED");
  });
});

describe("scope guards and concurrency", () => {
  it("CLOSED session denies writes, reads stay open; archived programme and revoked appointment denied", async () => {
    const closed = await seedScope("GRD1", { sessionStatus: "CLOSED" });
    const a = await seedRegistration(closed, "CSC/701");
    await expectAppError(
      service.allocateIndividual({
        ...closed.command,
        body: { student_registration_id: a.registrationId },
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
    const listed = await service.listGroups({
      ...closed.command,
      query: { limit: 10 },
    });
    expect(listed.items).toEqual([]);

    const archived = await seedScope("GRD2", { programmeStatus: "ARCHIVED" });
    const b = await seedRegistration(archived, "CSC/702");
    const c = await seedRegistration(archived, "CSC/703");
    await expectAppError(
      service.createGroup({
        ...archived.command,
        body: {
          group_code: "CSC-GRP-01",
          member_student_registration_ids: [
            b.registrationId,
            c.registrationId,
          ],
          designated_submitter_registration_ids: [b.registrationId],
        },
      }),
      "PROGRAMME_ARCHIVED",
      409,
    );

    const revoked = await seedScope("GRD3", { appointmentStatus: "ARCHIVED" });
    const d = await seedRegistration(revoked, "CSC/704");
    await expectAppError(
      service.allocateIndividual({
        ...revoked.command,
        body: { student_registration_id: d.registrationId },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });

  it("concurrent double allocation: exactly one wins (FR-071 race)", async () => {
    const scope = await seedScope("RACE1");
    const a = await seedRegistration(scope, "CSC/801");
    const b = await seedRegistration(scope, "CSC/802");
    const results = await Promise.allSettled([
      service.allocateIndividual({
        ...scope.command,
        body: { student_registration_id: a.registrationId },
      }),
      service.createGroup({
        ...scope.command,
        body: {
          group_code: "CSC-GRP-RACE",
          member_student_registration_ids: [
            a.registrationId,
            b.registrationId,
          ],
          designated_submitter_registration_ids: [b.registrationId],
        },
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const projects = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM projects WHERE institution_id = $1`,
      [scope.tenant.institutionId],
    );
    expect(projects.rows[0]?.count).toBe("1");
  });

  it("concurrent duplicate group code: exactly one wins", async () => {
    const scope = await seedScope("RACE2");
    const a = await seedRegistration(scope, "CSC/901");
    const b = await seedRegistration(scope, "CSC/902");
    const c = await seedRegistration(scope, "CSC/903");
    const d = await seedRegistration(scope, "CSC/904");
    const results = await Promise.allSettled([
      service.createGroup({
        ...scope.command,
        body: {
          group_code: "CSC-GRP-DUP",
          member_student_registration_ids: [
            a.registrationId,
            b.registrationId,
          ],
          designated_submitter_registration_ids: [a.registrationId],
        },
      }),
      service.createGroup({
        ...scope.command,
        body: {
          group_code: "CSC-GRP-DUP",
          member_student_registration_ids: [
            c.registrationId,
            d.registrationId,
          ],
          designated_submitter_registration_ids: [c.registrationId],
        },
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("programme archive guard fires on real allocated projects (FR-033)", async () => {
    const scope = await seedScope("ARC1");
    const a = await seedRegistration(scope, "CSC/1001");
    await service.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    // Revoke the appointment so the project guard is the one that fires.
    await sql.query(
      `UPDATE coordinator_appointments SET status = 'ARCHIVED' WHERE id = $1`,
      [scope.command.appointmentId],
    );
    await expectAppError(
      institutionService.updateProgramme({
        institutionId: scope.tenant.institutionId,
        tenantContext: {
          institutionId: scope.tenant.institutionId,
          isPlatformAdmin: false,
          activeRole: RoleCode.INSTITUTIONAL_ADMIN,
          coordinatorAppointmentId: null,
        },
        actor: {
          userId: scope.tenant.adminId,
          activeRole: RoleCode.INSTITUTIONAL_ADMIN,
          ip: "203.0.113.9",
        },
        programmeId: scope.programmeId,
        body: updateProgrammeBodySchema.parse({ status: "ARCHIVED" }),
      }),
      "VALIDATION_ERROR",
      400,
      "status",
    );
  });
});
