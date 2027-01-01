import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { RoleCode } from "@clario/shared-contracts";
import type { Request } from "express";
import { Client } from "pg";
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AppError } from "../../../errors/app-error.js";
import { PrismaClient } from "../../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  appendAuditRecord,
} from "../../../infrastructure/audit/audit-writer.js";
import {
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { appendCoordinatorAudit } from "../../../modules/coordinator/coordinator-audit.js";
import {
  assertCoordinatorScopeWritable,
  loadCoordinatorScope,
  requireCoordinatorActor,
} from "../../../modules/coordinator/coordinator-scope.js";
import type { CoordinatorScope } from "../../../modules/coordinator/coordinator.types.js";
import {
  assertFormalSubmitter,
  assertProjectRelationship,
  assertProjectWritable,
  loadProjectAccess,
} from "../../../modules/coordinator/project-access.js";
import {
  acquireInstitutionLifecycleLock,
  readInstitutionUserCapacity,
} from "../../../modules/institution/institution-capacity.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;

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
     VALUES ($1, $2, 'Enabler Contact', $3, 'ACTIVE') RETURNING id`,
    [
      `Enabler University ${code}`,
      code.slice(0, 20).toLowerCase(),
      `enabler-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const adminId = await seedUser(institutionId, "ADMIN", "ACTIVE");
  return { institutionId, adminId };
}

async function seedUser(
  institutionId: string,
  code: string,
  status: "ACTIVE" | "INVITED" | "DEACTIVATED" = "ACTIVE",
): Promise<string> {
  const tag = uniq(code);
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, $5, FALSE, FALSE) RETURNING id`,
    [
      institutionId,
      `${tag}/001`,
      `User ${tag}`,
      `${tag.toLowerCase()}@example.edu`,
      status,
    ],
  );
  return firstRow(user.rows).id;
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

async function seedAppointment(
  tenant: Tenant,
  userId: string,
  programmeId: string,
  sessionId: string,
  status: "ACTIVE" | "ARCHIVED" = "ACTIVE",
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status,
        appointed_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [tenant.institutionId, userId, programmeId, sessionId, status, tenant.adminId],
  );
  return firstRow(row.rows).id;
}

async function seedProject(
  tenant: Tenant,
  programmeId: string,
  sessionId: string,
  projectType: "INDIVIDUAL" | "GROUP",
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type)
     VALUES ($1, $2, $3, $4) RETURNING id`,
    [tenant.institutionId, programmeId, sessionId, projectType],
  );
  return firstRow(row.rows).id;
}

async function seedRegistration(
  tenant: Tenant,
  programmeId: string,
  sessionId: string,
  studentUserId: string,
  projectId: string | null,
  arrangement: "UNASSIGNED" | "INDIVIDUAL" | "GROUP",
  groupId: string | null = null,
): Promise<string> {
  const tag = uniq("MAT");
  const row = await sql.query<{ id: string }>(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, cohort_status, arrangement_type, project_id,
        group_id, registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, 'ALLOCATED', $6, $7, $8, $9) RETURNING id`,
    [
      tenant.institutionId,
      programmeId,
      sessionId,
      studentUserId,
      `CSC/2026/${tag}`,
      arrangement,
      projectId,
      groupId,
      tenant.adminId,
    ],
  );
  return firstRow(row.rows).id;
}

function tenantContext(
  tenant: Tenant,
  activeRole: RoleCode,
  appointmentId: string | null = null,
): TenantContext {
  return {
    institutionId: tenant.institutionId,
    isPlatformAdmin: false,
    activeRole,
    coordinatorAppointmentId: appointmentId,
  };
}

async function inTenant<T>(
  context: TenantContext,
  handler: Parameters<typeof withTenantTransaction<T>>[1],
): Promise<T> {
  return withTenantTransaction(context, handler, { client: db });
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  status: number,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    expect((error as AppError).status).toBe(status);
    return;
  }
  throw new Error(`expected AppError ${code}`);
}

function expectSyncAppError(
  fn: () => unknown,
  code: string,
  status: number,
): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    expect((error as AppError).status).toBe(status);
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
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("coordinator scope loader (BR-03)", () => {
  it("loads the authoritative programme/session from the appointment row", async () => {
    const tenant = await seedTenant("SCOPE1");
    const { programmeId, departmentId } = await seedHierarchy(tenant, "CSC");
    const sessionId = await seedSession(tenant, "UPCOMING");
    const coordinatorId = await seedUser(tenant.institutionId, "COORD");
    const appointmentId = await seedAppointment(
      tenant,
      coordinatorId,
      programmeId,
      sessionId,
    );
    // Rename after "login": the loader must not trust cached session labels.
    await sql.query(`UPDATE programmes SET name = 'B.Sc. Computing' WHERE id = $1`, [
      programmeId,
    ]);

    const scope = await inTenant(
      tenantContext(tenant, RoleCode.PROJECT_COORDINATOR, appointmentId),
      (tx) =>
        loadCoordinatorScope(tx, {
          institutionId: tenant.institutionId,
          appointmentId,
          coordinatorUserId: coordinatorId,
        }),
    );

    expect(scope).toMatchObject({
      institutionId: tenant.institutionId,
      appointmentId,
      coordinatorUserId: coordinatorId,
      programmeId,
      programmeName: "B.Sc. Computing",
      programmeStatus: "ACTIVE",
      departmentId,
      academicSessionId: sessionId,
      academicSessionStatus: "UPCOMING",
    });
    expect(() => assertCoordinatorScopeWritable(scope)).not.toThrow();
  });

  it("fails closed for revoked, other-user and cross-tenant appointments", async () => {
    const tenant = await seedTenant("SCOPE2");
    const other = await seedTenant("SCOPE3");
    const { programmeId } = await seedHierarchy(tenant, "CSC");
    const sessionId = await seedSession(tenant);
    const coordinatorId = await seedUser(tenant.institutionId, "COORD");
    const strangerId = await seedUser(tenant.institutionId, "STRANGER");
    const revokedId = await seedAppointment(
      tenant,
      coordinatorId,
      programmeId,
      sessionId,
      "ARCHIVED",
    );
    const activeId = await seedAppointment(
      tenant,
      coordinatorId,
      programmeId,
      sessionId,
    );

    const context = tenantContext(
      tenant,
      RoleCode.PROJECT_COORDINATOR,
      activeId,
    );
    await expectAppError(
      inTenant(context, (tx) =>
        loadCoordinatorScope(tx, {
          institutionId: tenant.institutionId,
          appointmentId: revokedId,
          coordinatorUserId: coordinatorId,
        }),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    await expectAppError(
      inTenant(context, (tx) =>
        loadCoordinatorScope(tx, {
          institutionId: tenant.institutionId,
          appointmentId: activeId,
          coordinatorUserId: strangerId,
        }),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    // Cross-tenant: the appointment exists, but under another institution.
    await expectAppError(
      inTenant(
        tenantContext(other, RoleCode.PROJECT_COORDINATOR, activeId),
        (tx) =>
          loadCoordinatorScope(tx, {
            institutionId: other.institutionId,
            appointmentId: activeId,
            coordinatorUserId: coordinatorId,
          }),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });

  it("write guard: CLOSED session and archived programme deny, reads stay open (AC-F12-03)", async () => {
    const tenant = await seedTenant("GUARD1");
    const { programmeId } = await seedHierarchy(tenant, "CSC");
    const closedSessionId = await seedSession(tenant, "CLOSED");
    const coordinatorId = await seedUser(tenant.institutionId, "COORD");
    const appointmentId = await seedAppointment(
      tenant,
      coordinatorId,
      programmeId,
      closedSessionId,
    );

    const closedScope = await inTenant(
      tenantContext(tenant, RoleCode.PROJECT_COORDINATOR, appointmentId),
      (tx) =>
        loadCoordinatorScope(tx, {
          institutionId: tenant.institutionId,
          appointmentId,
          coordinatorUserId: coordinatorId,
        }),
    );
    expect(closedScope.academicSessionStatus).toBe("CLOSED");
    expectSyncAppError(
      () => assertCoordinatorScopeWritable(closedScope),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );

    const archived = await seedHierarchy(tenant, "MTH", "ARCHIVED");
    const activeSessionId = await seedSession(tenant, "ACTIVE");
    const archivedAppointmentId = await seedAppointment(
      tenant,
      coordinatorId,
      archived.programmeId,
      activeSessionId,
    );
    const archivedScope = await inTenant(
      tenantContext(
        tenant,
        RoleCode.PROJECT_COORDINATOR,
        archivedAppointmentId,
      ),
      (tx) =>
        loadCoordinatorScope(tx, {
          institutionId: tenant.institutionId,
          appointmentId: archivedAppointmentId,
          coordinatorUserId: coordinatorId,
        }),
    );
    expectSyncAppError(
      () => assertCoordinatorScopeWritable(archivedScope),
      "PROGRAMME_ARCHIVED",
      409,
    );
  });
});

describe("requireCoordinatorActor controller gate", () => {
  const appointmentId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const institutionId = "11111111-1111-4111-8111-111111111111";

  function fakeRequest(overrides: Record<string, unknown> = {}): Request {
    return {
      ip: "203.0.113.9",
      tenantContext: {
        institutionId,
        isPlatformAdmin: false,
        activeRole: RoleCode.PROJECT_COORDINATOR,
        coordinatorAppointmentId: appointmentId,
      },
      authContext: {
        userId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        institutionId,
        activeRole: RoleCode.PROJECT_COORDINATOR,
        activeCoordinatorScope: { appointmentId },
      },
      ...overrides,
    } as unknown as Request;
  }

  it("accepts a bound coordinator session", () => {
    const scope = requireCoordinatorActor(fakeRequest());
    expect(scope.appointmentId).toBe(appointmentId);
    expect(scope.actor.activeRole).toBe(RoleCode.PROJECT_COORDINATOR);
  });

  it("denies IA and supervisor contexts on coordinator routes", () => {
    for (const activeRole of [
      RoleCode.INSTITUTIONAL_ADMIN,
      RoleCode.PROJECT_SUPERVISOR,
      RoleCode.STUDENT,
    ]) {
      expectSyncAppError(
        () =>
          requireCoordinatorActor(
            fakeRequest({
              authContext: {
                userId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
                institutionId,
                activeRole,
                activeCoordinatorScope: null,
              },
            }),
          ),
        "OUT_OF_ASSIGNMENT_SCOPE",
        403,
      );
    }
  });

  it("denies appointment mismatch and missing PEP context", () => {
    expectSyncAppError(
      () =>
        requireCoordinatorActor(
          fakeRequest({
            tenantContext: {
              institutionId,
              isPlatformAdmin: false,
              activeRole: RoleCode.PROJECT_COORDINATOR,
              coordinatorAppointmentId:
                "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            },
          }),
        ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    expectSyncAppError(
      () =>
        requireCoordinatorActor({
          ip: "203.0.113.9",
        } as unknown as Request),
      "UNAUTHORIZED_SESSION",
      401,
    );
  });
});

describe("per-project authorization (SEC-11/SEC-12)", () => {
  async function seedIndividualProject(code: string) {
    const tenant = await seedTenant(code);
    const { programmeId, departmentId } = await seedHierarchy(tenant, "CSC");
    const sessionId = await seedSession(tenant);
    const projectId = await seedProject(
      tenant,
      programmeId,
      sessionId,
      "INDIVIDUAL",
    );
    const ownerId = await seedUser(tenant.institutionId, "OWNER");
    const registrationId = await seedRegistration(
      tenant,
      programmeId,
      sessionId,
      ownerId,
      projectId,
      "INDIVIDUAL",
    );
    return {
      tenant,
      programmeId,
      departmentId,
      sessionId,
      projectId,
      ownerId,
      registrationId,
    };
  }

  it("grants the individual owner and denies other students and IA", async () => {
    const seed = await seedIndividualProject("PROJ1");
    const otherStudentId = await seedUser(seed.tenant.institutionId, "OTHER");

    const access = await inTenant(
      tenantContext(seed.tenant, RoleCode.STUDENT),
      (tx) =>
        loadProjectAccess(tx, {
          institutionId: seed.tenant.institutionId,
          projectId: seed.projectId,
          userId: seed.ownerId,
          activeRole: RoleCode.STUDENT,
        }),
    );
    expect(access.relationship).toBe("OWNER_STUDENT");
    expect(access.studentRegistrationId).toBe(seed.registrationId);
    expect(() => assertFormalSubmitter(access)).not.toThrow();
    expect(() => assertProjectWritable(access)).not.toThrow();

    await expectAppError(
      inTenant(tenantContext(seed.tenant, RoleCode.STUDENT), (tx) =>
        loadProjectAccess(tx, {
          institutionId: seed.tenant.institutionId,
          projectId: seed.projectId,
          userId: otherStudentId,
          activeRole: RoleCode.STUDENT,
        }),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    await expectAppError(
      inTenant(
        tenantContext(seed.tenant, RoleCode.INSTITUTIONAL_ADMIN),
        (tx) =>
          loadProjectAccess(tx, {
            institutionId: seed.tenant.institutionId,
            projectId: seed.projectId,
            userId: seed.tenant.adminId,
            activeRole: RoleCode.INSTITUTIONAL_ADMIN,
          }),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });

  it("resolves group member vs designated submitter and enforces BR-08", async () => {
    const tenant = await seedTenant("PROJ2");
    const { programmeId } = await seedHierarchy(tenant, "CSC");
    const sessionId = await seedSession(tenant);
    const projectId = await seedProject(tenant, programmeId, sessionId, "GROUP");
    const group = await sql.query<{ id: string }>(
      `INSERT INTO project_groups
         (institution_id, programme_id, academic_session_id, project_id,
          group_code, created_by_coordinator_id)
       VALUES ($1, $2, $3, $4, 'CSC-GRP-01', $5) RETURNING id`,
      [tenant.institutionId, programmeId, sessionId, projectId, tenant.adminId],
    );
    const groupId = firstRow(group.rows).id;
    const submitterId = await seedUser(tenant.institutionId, "SUBMITTER");
    const memberId = await seedUser(tenant.institutionId, "MEMBER");
    for (const [userId, isSubmitter] of [
      [submitterId, true],
      [memberId, false],
    ] as const) {
      const registrationId = await seedRegistration(
        tenant,
        programmeId,
        sessionId,
        userId,
        projectId,
        "GROUP",
        groupId,
      );
      await sql.query(
        `INSERT INTO project_group_members
           (institution_id, group_id, project_id, student_registration_id,
            student_user_id, is_designated_submitter,
            designated_by_coordinator_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          tenant.institutionId,
          groupId,
          projectId,
          registrationId,
          userId,
          isSubmitter,
          tenant.adminId,
        ],
      );
    }

    const submitterAccess = await inTenant(
      tenantContext(tenant, RoleCode.STUDENT),
      (tx) =>
        loadProjectAccess(tx, {
          institutionId: tenant.institutionId,
          projectId,
          userId: submitterId,
          activeRole: RoleCode.STUDENT,
        }),
    );
    expect(submitterAccess.relationship).toBe("DESIGNATED_SUBMITTER");
    expect(submitterAccess.isDesignatedSubmitter).toBe(true);
    expect(submitterAccess.groupId).toBe(groupId);
    expect(() => assertFormalSubmitter(submitterAccess)).not.toThrow();

    const memberAccess = await inTenant(
      tenantContext(tenant, RoleCode.STUDENT),
      (tx) =>
        loadProjectAccess(tx, {
          institutionId: tenant.institutionId,
          projectId,
          userId: memberId,
          activeRole: RoleCode.STUDENT,
        }),
    );
    expect(memberAccess.relationship).toBe("GROUP_MEMBER");
    expectSyncAppError(
      () => assertFormalSubmitter(memberAccess),
      "BR_08_DESIGNATED_SUBMITTER_ONLY",
      409,
    );
  });

  it("grants the assigned supervisor via ACTIVE history; former and unassigned denied", async () => {
    const seed = await seedIndividualProject("PROJ3");
    const supervisorId = await seedUser(seed.tenant.institutionId, "SUPER");
    const formerId = await seedUser(seed.tenant.institutionId, "FORMER");
    const unassignedId = await seedUser(seed.tenant.institutionId, "UNASSIGNED");

    async function seedSupervision(
      userId: string,
      status: "ACTIVE" | "REASSIGNED_HISTORICAL",
    ): Promise<void> {
      const record = await sql.query<{ id: string }>(
        `INSERT INTO supervisor_records
           (institution_id, user_id, primary_department_id, academic_title)
         VALUES ($1, $2, $3, 'Dr.') RETURNING id`,
        [seed.tenant.institutionId, userId, seed.departmentId],
      );
      await sql.query(
        `INSERT INTO project_supervision_history
           (institution_id, programme_id, academic_session_id, project_id,
            supervisor_user_id, supervisor_record_id, assignment_status,
            assigned_by_coordinator_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          seed.tenant.institutionId,
          seed.programmeId,
          seed.sessionId,
          seed.projectId,
          userId,
          firstRow(record.rows).id,
          status,
          seed.tenant.adminId,
        ],
      );
    }
    await seedSupervision(supervisorId, "ACTIVE");
    await seedSupervision(formerId, "REASSIGNED_HISTORICAL");
    // A topic proposal must exist before the BR-05 trigger allows any
    // current_supervisor_user_id update on the project row.
    await sql.query(
      `INSERT INTO topic_proposals
         (institution_id, programme_id, academic_session_id, project_id,
          proposed_title, problem_statement, objectives, methodology,
          submitted_by_user_id)
       VALUES ($1, $2, $3, $4, 'Seeded topic title',
               'Seeded problem statement with enough length for the check.',
               'Seeded objectives text', 'Methodology', $5)`,
      [
        seed.tenant.institutionId,
        seed.programmeId,
        seed.sessionId,
        seed.projectId,
        seed.ownerId,
      ],
    );
    // Denormalized column deliberately stale: history is authoritative.
    await sql.query(
      `UPDATE projects SET current_supervisor_user_id = $1 WHERE id = $2`,
      [formerId, seed.projectId],
    );

    const access = await inTenant(
      tenantContext(seed.tenant, RoleCode.PROJECT_SUPERVISOR),
      (tx) =>
        loadProjectAccess(tx, {
          institutionId: seed.tenant.institutionId,
          projectId: seed.projectId,
          userId: supervisorId,
          activeRole: RoleCode.PROJECT_SUPERVISOR,
        }),
    );
    expect(access.relationship).toBe("ASSIGNED_SUPERVISOR");
    expect(() =>
      assertProjectRelationship(access, ["ASSIGNED_SUPERVISOR"]),
    ).not.toThrow();
    expectSyncAppError(
      () => assertProjectRelationship(access, ["COORDINATOR_OF_SCOPE"]),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    for (const userId of [formerId, unassignedId]) {
      await expectAppError(
        inTenant(
          tenantContext(seed.tenant, RoleCode.PROJECT_SUPERVISOR),
          (tx) =>
            loadProjectAccess(tx, {
              institutionId: seed.tenant.institutionId,
              projectId: seed.projectId,
              userId,
              activeRole: RoleCode.PROJECT_SUPERVISOR,
            }),
        ),
        "OUT_OF_ASSIGNMENT_SCOPE",
        403,
      );
    }
  });

  it("grants coordinator-of-scope only; cross-tenant project reads as 404", async () => {
    const seed = await seedIndividualProject("PROJ4");
    const other = await seedTenant("PROJ5");
    const coordinatorId = await seedUser(seed.tenant.institutionId, "COORD");
    const appointmentId = await seedAppointment(
      seed.tenant,
      coordinatorId,
      seed.programmeId,
      seed.sessionId,
    );
    const otherProgramme = await seedHierarchy(seed.tenant, "MTH");
    const wrongAppointmentId = await seedAppointment(
      seed.tenant,
      coordinatorId,
      otherProgramme.programmeId,
      seed.sessionId,
    );

    async function scopeFor(appointment: string): Promise<CoordinatorScope> {
      return inTenant(
        tenantContext(seed.tenant, RoleCode.PROJECT_COORDINATOR, appointment),
        (tx) =>
          loadCoordinatorScope(tx, {
            institutionId: seed.tenant.institutionId,
            appointmentId: appointment,
            coordinatorUserId: coordinatorId,
          }),
      );
    }

    const access = await inTenant(
      tenantContext(seed.tenant, RoleCode.PROJECT_COORDINATOR, appointmentId),
      async (tx) =>
        loadProjectAccess(tx, {
          institutionId: seed.tenant.institutionId,
          projectId: seed.projectId,
          userId: coordinatorId,
          activeRole: RoleCode.PROJECT_COORDINATOR,
          coordinatorScope: await scopeFor(appointmentId),
        }),
    );
    expect(access.relationship).toBe("COORDINATOR_OF_SCOPE");

    await expectAppError(
      inTenant(
        tenantContext(
          seed.tenant,
          RoleCode.PROJECT_COORDINATOR,
          wrongAppointmentId,
        ),
        async (tx) =>
          loadProjectAccess(tx, {
            institutionId: seed.tenant.institutionId,
            projectId: seed.projectId,
            userId: coordinatorId,
            activeRole: RoleCode.PROJECT_COORDINATOR,
            coordinatorScope: await scopeFor(wrongAppointmentId),
          }),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    await expectAppError(
      inTenant(tenantContext(other, RoleCode.STUDENT), (tx) =>
        loadProjectAccess(tx, {
          institutionId: other.institutionId,
          projectId: seed.projectId,
          userId: other.adminId,
          activeRole: RoleCode.STUDENT,
        }),
      ),
      "RESOURCE_NOT_FOUND",
      404,
    );
  });

  it("project write guard denies student writes in a CLOSED session", async () => {
    const tenant = await seedTenant("PROJ6");
    const { programmeId } = await seedHierarchy(tenant, "CSC");
    const sessionId = await seedSession(tenant, "CLOSED");
    const projectId = await seedProject(
      tenant,
      programmeId,
      sessionId,
      "INDIVIDUAL",
    );
    const ownerId = await seedUser(tenant.institutionId, "OWNER");
    await seedRegistration(
      tenant,
      programmeId,
      sessionId,
      ownerId,
      projectId,
      "INDIVIDUAL",
    );

    const access = await inTenant(tenantContext(tenant, RoleCode.STUDENT), (tx) =>
      loadProjectAccess(tx, {
        institutionId: tenant.institutionId,
        projectId,
        userId: ownerId,
        activeRole: RoleCode.STUDENT,
      }),
    );
    expect(access.project.academicSessionStatus).toBe("CLOSED");
    expectSyncAppError(
      () => assertProjectWritable(access),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
  });
});

describe("scoped audit helper (FR-280)", () => {
  it("writes scope columns, project id and confidential flag in-transaction", async () => {
    const tenant = await seedTenant("AUDIT1");
    const { programmeId } = await seedHierarchy(tenant, "CSC");
    const sessionId = await seedSession(tenant);
    const coordinatorId = await seedUser(tenant.institutionId, "COORD");
    const appointmentId = await seedAppointment(
      tenant,
      coordinatorId,
      programmeId,
      sessionId,
    );
    const projectId = await seedProject(
      tenant,
      programmeId,
      sessionId,
      "INDIVIDUAL",
    );

    await inTenant(
      tenantContext(tenant, RoleCode.PROJECT_COORDINATOR, appointmentId),
      async (tx) => {
        const scope = await loadCoordinatorScope(tx, {
          institutionId: tenant.institutionId,
          appointmentId,
          coordinatorUserId: coordinatorId,
        });
        await appendCoordinatorAudit(appendAuditRecord, tx, {
          scope,
          projectId,
          actor: {
            userId: coordinatorId,
            activeRole: RoleCode.PROJECT_COORDINATOR,
            ip: "203.0.113.9",
          },
          actionCode: AUDIT_ACTIONS.INDIVIDUAL_PROJECT_ALLOCATED,
          targetEntityType: "projects",
          targetEntityId: projectId,
          resultingState: { project_type: "INDIVIDUAL" },
          isConfidentialAcademicPayload: true,
        });
      },
    );

    const rows = await sql.query<{
      institution_id: string;
      programme_id: string;
      academic_session_id: string;
      project_id: string;
      actor_user_id: string;
      actor_role: string;
      is_confidential_academic_payload: boolean;
      resulting_state_jsonb: { project_type: string };
    }>(
      `SELECT institution_id, programme_id, academic_session_id, project_id,
              actor_user_id, actor_role, is_confidential_academic_payload,
              resulting_state_jsonb
         FROM audit_logs WHERE target_entity_id = $1`,
      [projectId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(firstRow(rows.rows)).toMatchObject({
      institution_id: tenant.institutionId,
      programme_id: programmeId,
      academic_session_id: sessionId,
      project_id: projectId,
      actor_user_id: coordinatorId,
      actor_role: "PROJECT_COORDINATOR",
      is_confidential_academic_payload: true,
      resulting_state_jsonb: { project_type: "INDIVIDUAL" },
    });
  });
});

describe("capacity gate extraction (FR-039)", () => {
  it("counts ACTIVE+INVITED against the ceiling when no subscription exists", async () => {
    const tenant = await seedTenant("CAP1");
    await seedUser(tenant.institutionId, "ACTIVE1", "ACTIVE");
    await seedUser(tenant.institutionId, "INVITED1", "INVITED");
    await seedUser(tenant.institutionId, "DEACT1", "DEACTIVATED");

    const capacity = await inTenant(
      tenantContext(tenant, RoleCode.INSTITUTIONAL_ADMIN),
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, tenant.institutionId);
        return readInstitutionUserCapacity(tx, tenant.institutionId);
      },
    );
    // Admin + ACTIVE + INVITED count; DEACTIVATED does not.
    expect(capacity).toEqual({ countedUsers: 3, limit: 5000 });
  });

  it("uses the contracted maximum, capped at the 5,000 ceiling", async () => {
    async function capacityWithContract(
      code: string,
      contractedMaxUsers: number,
    ): Promise<{ countedUsers: number; limit: number }> {
      const tenant = await seedTenant(code);
      const plan = await sql.query<{ id: string }>(
        `INSERT INTO subscription_plans
           (plan_code, plan_name, price_kobo, billing_interval,
            billing_duration_days, max_user_capacity, status)
         VALUES ($1, $2, 1000000, 'ANNUAL', 365, $3, 'ACTIVE')
         RETURNING id`,
        [
          `PLAN-${code}`,
          `Plan ${code}`,
          Math.min(Math.max(contractedMaxUsers, 1), 5000),
        ],
      );
      await sql.query(
        `INSERT INTO institutional_subscriptions
           (institution_id, plan_id, contracted_price_kobo,
            contracted_max_users, subscription_status, billing_legal_name,
            billing_email)
         VALUES ($1, $2, 1000000, $3, 'ACTIVE', $4, $5)`,
        [
          tenant.institutionId,
          firstRow(plan.rows).id,
          contractedMaxUsers,
          `Capacity University ${code}`,
          `billing-${code.toLowerCase()}@example.edu`,
        ],
      );
      return inTenant(
        tenantContext(tenant, RoleCode.INSTITUTIONAL_ADMIN),
        (tx) => readInstitutionUserCapacity(tx, tenant.institutionId),
      );
    }

    expect(await capacityWithContract("CAP2", 3)).toEqual({
      countedUsers: 1,
      limit: 3,
    });
    // The DB check constraint caps contracted_max_users at 5,000, so the
    // helper's ceiling min() is belt-and-braces; contracted 5,000 binds.
    expect(await capacityWithContract("CAP3", 5000)).toEqual({
      countedUsers: 1,
      limit: 5000,
    });
  });
});
