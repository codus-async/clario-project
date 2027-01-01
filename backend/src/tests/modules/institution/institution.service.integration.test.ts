import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  AcademicEntityStatus,
  AcademicSessionStatus,
  RoleCode,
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
import { InstitutionService } from "../../../modules/institution/institution.service.js";
import type { InstitutionActor } from "../../../modules/institution/institution.types.js";
import {
  createAcademicSessionBodySchema,
  createDepartmentBodySchema,
  createFacultyBodySchema,
  createProgrammeBodySchema,
  updateDepartmentBodySchema,
  updateFacultyBodySchema,
  updateProgrammeBodySchema,
  updateTimezoneBodySchema,
} from "../../../modules/institution/schemas/institution-structure.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: InstitutionService;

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

/** Seeds an ACTIVE institution plus its Institutional Admin actor. */
async function seedTenant(code: string): Promise<TenantScope> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions (
       name, code_slug, primary_contact_name, primary_contact_email, account_status
     ) VALUES ($1, $2, 'Structure Test Contact', $3, 'ACTIVE')
     RETURNING id`,
    [
      `Structure Test University ${code}`,
      code.slice(0, 20),
      `structure-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users (
       institution_id, institutional_id_number, full_name, email,
       account_status, mfa_required
     ) VALUES ($1, $2, 'Structure Admin', $3, 'ACTIVE', TRUE)
     RETURNING id`,
    [institutionId, `${code}/ADMIN/0001`, `admin-${code.toLowerCase()}@example.edu`],
  );
  return {
    institutionId,
    tenantContext: {
      institutionId,
      isPlatformAdmin: false,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      coordinatorAppointmentId: null,
    },
    actor: {
      userId: firstRow(user.rows).id,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      ip: "203.0.113.9",
    },
  };
}

async function auditCodesFor(targetEntityId: string): Promise<string[]> {
  const rows = await sql.query<{ action_code: string }>(
    `SELECT action_code FROM audit_logs
      WHERE target_entity_id = $1 ORDER BY sequence_num ASC`,
    [targetEntityId],
  );
  return rows.rows.map((row) => row.action_code);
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
  const runInTenantTransaction: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) => withTenantTransaction(context, handler, { client: db, ...options });

  service = new InstitutionService({
    dependencies: {
      prisma: db,
      runInTenantTransaction,
      auditWriter: { appendAuditRecord },
      // F-13 dependencies, unused by the F-09–F-12 service.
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

describe("profile + timezone (FR-036)", () => {
  it("reads own profile and updates timezone with audit", async () => {
    const scope = await seedTenant("PROF1");
    const profile = await service.getProfile(scope);
    expect(profile).toMatchObject({
      id: scope.institutionId,
      timezone_iana: "Africa/Lagos",
      account_status: "ACTIVE",
      structure: {
        faculty_count: 0,
        department_count: 0,
        programme_count: 0,
        academic_session_count: 0,
      },
    });

    const updated = await service.updateTimezone({
      ...scope,
      body: updateTimezoneBodySchema.parse({ timezone_iana: "Africa/Accra" }),
    });
    expect(updated.timezone_iana).toBe("Africa/Accra");
    expect((await service.getProfile(scope)).timezone_iana).toBe(
      "Africa/Accra",
    );
    expect(await auditCodesFor(scope.institutionId)).toContain(
      "INSTITUTION_TIMEZONE_UPDATED",
    );
  });
});

describe("faculties (F-09, AC-F09-01…03)", () => {
  it("creates, lists, patches and archives with audit; duplicates rejected per tenant only", async () => {
    const a = await seedTenant("FAC1A");
    const b = await seedTenant("FAC1B");

    const created = await service.createFaculty({
      ...a,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Engineering",
        code: "eng",
        description: "Engineering programmes",
      }),
    });
    expect(created).toMatchObject({
      institution_id: a.institutionId,
      code: "ENG",
      status: AcademicEntityStatus.ACTIVE,
      active_departments_count: 0,
    });
    expect(await auditCodesFor(created.id)).toEqual(["FACULTY_CREATED"]);

    // AC-F09-02: same name/code in another institution is fine…
    const otherTenant = await service.createFaculty({
      ...b,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Engineering",
        code: "ENG",
      }),
    });
    expect(otherTenant.institution_id).toBe(b.institutionId);

    // …but duplicates inside A (any casing) are rejected.
    await expect(
      service.createFaculty({
        ...a,
        body: createFacultyBodySchema.parse({
          name: "Faculty of Technology",
          code: "eng",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      service.createFaculty({
        ...a,
        body: createFacultyBodySchema.parse({
          name: "faculty of engineering",
          code: "TEC",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const patched = await service.updateFaculty({
      ...a,
      facultyId: created.id,
      body: updateFacultyBodySchema.parse({
        description: "Updated description",
      }),
    });
    expect(patched.description).toBe("Updated description");

    const listed = await service.listFaculties({ ...a, query: {} });
    expect(listed.map((row) => row.id)).toEqual([created.id]);

    const archived = await service.updateFaculty({
      ...a,
      facultyId: created.id,
      body: updateFacultyBodySchema.parse({
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    expect(archived.status).toBe(AcademicEntityStatus.ARCHIVED);
    expect(await auditCodesFor(created.id)).toEqual([
      "FACULTY_CREATED",
      "FACULTY_UPDATED",
      "FACULTY_ARCHIVED",
    ]);
    expect(
      await service.listFaculties({
        ...a,
        query: { status: AcademicEntityStatus.ACTIVE },
      }),
    ).toEqual([]);
  });
});

describe("departments + programmes hierarchy (F-10/F-11)", () => {
  it("builds the hierarchy, derives faculty, reassigns with cascade, and enforces archive guards", async () => {
    const scope = await seedTenant("HIER1");
    const engineering = await service.createFaculty({
      ...scope,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Engineering",
        code: "ENG",
      }),
    });
    const science = await service.createFaculty({
      ...scope,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Science",
        code: "SCI",
      }),
    });

    const department = await service.createDepartment({
      ...scope,
      body: createDepartmentBodySchema.parse({
        faculty_id: engineering.id,
        name: "Computer Engineering",
        code: "CPE",
      }),
    });
    expect(department).toMatchObject({
      faculty_id: engineering.id,
      faculty_name: "Faculty of Engineering",
      active_programmes_count: 0,
    });
    expect(await auditCodesFor(department.id)).toEqual([
      "DEPARTMENT_CREATED",
    ]);

    // AC-F09-03: faculty with an active department cannot archive.
    await expect(
      service.updateFaculty({
        ...scope,
        facultyId: engineering.id,
        body: updateFacultyBodySchema.parse({
          status: AcademicEntityStatus.ARCHIVED,
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const programme = await service.createProgramme({
      ...scope,
      body: createProgrammeBodySchema.parse({
        department_id: department.id,
        name: "B.Eng. Computer Engineering",
        code: "BENG-CPE",
        degree_award_title: "B.Eng.",
      }),
    });
    // faculty_id derived from the department, never client input (FR-031).
    expect(programme).toMatchObject({
      faculty_id: engineering.id,
      department_id: department.id,
      department_name: "Computer Engineering",
      degree_award_title: "B.Eng.",
    });
    expect(await auditCodesFor(programme.id)).toEqual(["PROGRAMME_CREATED"]);

    // Department archive blocked with active programmes (FR-030).
    await expect(
      service.updateDepartment({
        ...scope,
        departmentId: department.id,
        body: updateDepartmentBodySchema.parse({
          status: AcademicEntityStatus.ARCHIVED,
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Reassign department to Science: programme faculty cascades (FR-030).
    const moved = await service.updateDepartment({
      ...scope,
      departmentId: department.id,
      body: updateDepartmentBodySchema.parse({ faculty_id: science.id }),
    });
    expect(moved.faculty_id).toBe(science.id);
    const programmes = await service.listProgrammes({ ...scope, query: {} });
    expect(programmes[0]?.faculty_id).toBe(science.id);
    expect(programmes[0]?.faculty_name).toBe("Faculty of Science");

    // Programme patch valid path.
    const patchedProgramme = await service.updateProgramme({
      ...scope,
      programmeId: programme.id,
      body: updateProgrammeBodySchema.parse({
        project_guidelines_markdown: "# Guidelines",
      }),
    });
    expect(patchedProgramme.project_guidelines_markdown).toBe("# Guidelines");

    // Lists with filters + counts.
    const departments = await service.listDepartments({
      ...scope,
      query: { faculty_id: science.id },
    });
    expect(departments).toHaveLength(1);
    expect(departments[0]?.active_programmes_count).toBe(1);
    const faculties = await service.listFaculties({ ...scope, query: {} });
    expect(
      faculties.find((row) => row.id === science.id)
        ?.active_departments_count,
    ).toBe(1);

    // Archive chain now succeeds bottom-up.
    await service.updateProgramme({
      ...scope,
      programmeId: programme.id,
      body: updateProgrammeBodySchema.parse({
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    await service.updateDepartment({
      ...scope,
      departmentId: department.id,
      body: updateDepartmentBodySchema.parse({
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    const archivedFaculty = await service.updateFaculty({
      ...scope,
      facultyId: science.id,
      body: updateFacultyBodySchema.parse({
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    expect(archivedFaculty.status).toBe(AcademicEntityStatus.ARCHIVED);
    expect(await auditCodesFor(programme.id)).toContain("PROGRAMME_ARCHIVED");
    expect(await auditCodesFor(department.id)).toContain(
      "DEPARTMENT_ARCHIVED",
    );
  });

  it("rejects archived parents (AC-F10-02) and duplicate department/programme name+code", async () => {
    const scope = await seedTenant("HIER2");
    const faculty = await service.createFaculty({
      ...scope,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Arts",
        code: "ART",
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    await expect(
      service.createDepartment({
        ...scope,
        body: createDepartmentBodySchema.parse({
          faculty_id: faculty.id,
          name: "History",
          code: "HIS",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const activeFaculty = await service.createFaculty({
      ...scope,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Law",
        code: "LAW",
      }),
    });
    const department = await service.createDepartment({
      ...scope,
      body: createDepartmentBodySchema.parse({
        faculty_id: activeFaculty.id,
        name: "Public Law",
        code: "PBL",
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    await expect(
      service.createProgramme({
        ...scope,
        body: createProgrammeBodySchema.parse({
          department_id: department.id,
          name: "LL.B. Public Law",
          code: "LLB-PBL",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      service.createDepartment({
        ...scope,
        body: createDepartmentBodySchema.parse({
          faculty_id: activeFaculty.id,
          name: "public law",
          code: "PVL",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("blocks programme archive with active coordinator appointment or active-session project (FR-033)", async () => {
    const scope = await seedTenant("HIER3");
    const faculty = await service.createFaculty({
      ...scope,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Engineering",
        code: "ENG",
      }),
    });
    const department = await service.createDepartment({
      ...scope,
      body: createDepartmentBodySchema.parse({
        faculty_id: faculty.id,
        name: "Computer Engineering",
        code: "CPE",
      }),
    });
    const programme = await service.createProgramme({
      ...scope,
      body: createProgrammeBodySchema.parse({
        department_id: department.id,
        name: "B.Eng. Computer Engineering",
        code: "BENG-CPE",
      }),
    });
    const session = await service.createAcademicSession({
      ...scope,
      body: createAcademicSessionBodySchema.parse({
        session_label: "2026/2027",
        start_date: "2026-10-01",
        end_date: "2027-07-31",
        status: AcademicSessionStatus.ACTIVE,
      }),
    });

    // Active-session project (AC-F11-02 shape; Slice 4 writes these rows).
    await sql.query(
      `INSERT INTO projects (institution_id, programme_id, academic_session_id, project_type)
       VALUES ($1, $2, $3, 'INDIVIDUAL')`,
      [scope.institutionId, programme.id, session.id],
    );
    await expect(
      service.updateProgramme({
        ...scope,
        programmeId: programme.id,
        body: updateProgrammeBodySchema.parse({
          status: AcademicEntityStatus.ARCHIVED,
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Coordinator appointment guard on a second programme.
    const programme2 = await service.createProgramme({
      ...scope,
      body: createProgrammeBodySchema.parse({
        department_id: department.id,
        name: "B.Eng. Software Engineering",
        code: "BENG-SWE",
      }),
    });
    await sql.query(
      `INSERT INTO coordinator_appointments (
         institution_id, user_id, programme_id, academic_session_id,
         status, appointed_by_user_id
       ) VALUES ($1, $2, $3, $4, 'ACTIVE', $2)`,
      [scope.institutionId, scope.actor.userId, programme2.id, session.id],
    );
    await expect(
      service.updateProgramme({
        ...scope,
        programmeId: programme2.id,
        body: updateProgrammeBodySchema.parse({
          status: AcademicEntityStatus.ARCHIVED,
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Slice 4 Step 6: cohort registration in an ACTIVE session blocks
    // archiving even when unallocated (no project) and no coordinator
    // appointment exists.
    const programme3 = await service.createProgramme({
      ...scope,
      body: createProgrammeBodySchema.parse({
        department_id: department.id,
        name: "B.Eng. Mechatronics Engineering",
        code: "BENG-MCT",
      }),
    });
    const student = await sql.query<{ id: string }>(
      `INSERT INTO users (
         institution_id, institutional_id_number, full_name, email,
         account_status, mfa_required
       ) VALUES ($1, 'HIER3/STU/0001', 'Cohort Student',
                 'cohort-hier3@example.edu', 'ACTIVE', FALSE)
       RETURNING id`,
      [scope.institutionId],
    );
    await sql.query(
      `INSERT INTO student_project_registrations (
         institution_id, programme_id, academic_session_id, student_user_id,
         matriculation_number, registered_by_coordinator_id
       ) VALUES ($1, $2, $3, $4, 'HIER3/STU/0001', $5)`,
      [
        scope.institutionId,
        programme3.id,
        session.id,
        firstRow(student.rows).id,
        scope.actor.userId,
      ],
    );
    await expect(
      service.updateProgramme({
        ...scope,
        programmeId: programme3.id,
        body: updateProgrammeBodySchema.parse({
          status: AcademicEntityStatus.ARCHIVED,
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // UPCOMING-session registrations do not block (plan Step 6: ACTIVE).
    const upcoming = await service.createAcademicSession({
      ...scope,
      body: createAcademicSessionBodySchema.parse({
        session_label: "2027/2028",
        start_date: "2027-10-01",
        end_date: "2028-07-31",
        status: AcademicSessionStatus.UPCOMING,
      }),
    });
    const programme4 = await service.createProgramme({
      ...scope,
      body: createProgrammeBodySchema.parse({
        department_id: department.id,
        name: "B.Eng. Robotics Engineering",
        code: "BENG-ROB",
      }),
    });
    await sql.query(
      `INSERT INTO student_project_registrations (
         institution_id, programme_id, academic_session_id, student_user_id,
         matriculation_number, registered_by_coordinator_id
       ) VALUES ($1, $2, $3, $4, 'HIER3/STU/0001', $5)`,
      [
        scope.institutionId,
        programme4.id,
        upcoming.id,
        firstRow(student.rows).id,
        scope.actor.userId,
      ],
    );
    const archivedProgramme4 = await service.updateProgramme({
      ...scope,
      programmeId: programme4.id,
      body: updateProgrammeBodySchema.parse({
        status: AcademicEntityStatus.ARCHIVED,
      }),
    });
    expect(archivedProgramme4.status).toBe(AcademicEntityStatus.ARCHIVED);
  });
});

describe("academic sessions (F-12, AC-F12-01/02)", () => {
  it("creates (multiple ACTIVE + overlaps allowed), transitions UPCOMING→ACTIVE→CLOSED only, records closure", async () => {
    const scope = await seedTenant("SESS1");

    const active = await service.createAcademicSession({
      ...scope,
      body: createAcademicSessionBodySchema.parse({
        session_label: "2026/2027",
        start_date: "2026-10-01",
        end_date: "2027-07-31",
        status: AcademicSessionStatus.ACTIVE,
      }),
    });
    expect(active).toMatchObject({
      session_label: "2026/2027",
      start_date: "2026-10-01",
      end_date: "2027-07-31",
      status: AcademicSessionStatus.ACTIVE,
      institution_timezone: "Africa/Lagos",
      closed_at_utc: null,
    });

    // Overlapping range + a second ACTIVE session are allowed (approved
    // Slice 3 default, decision 6).
    const overlapping = await service.createAcademicSession({
      ...scope,
      body: createAcademicSessionBodySchema.parse({
        session_label: "2026/2027 Part-Time",
        start_date: "2027-01-01",
        end_date: "2027-12-31",
        status: AcademicSessionStatus.ACTIVE,
      }),
    });
    expect(overlapping.status).toBe(AcademicSessionStatus.ACTIVE);

    const upcoming = await service.createAcademicSession({
      ...scope,
      body: createAcademicSessionBodySchema.parse({
        session_label: "2027/2028",
        start_date: "2027-10-01",
        end_date: "2028-07-31",
      }),
    });
    expect(upcoming.status).toBe(AcademicSessionStatus.UPCOMING);

    await expect(
      service.createAcademicSession({
        ...scope,
        body: createAcademicSessionBodySchema.parse({
          session_label: "2026/2027",
          start_date: "2026-10-01",
          end_date: "2027-07-31",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Illegal: UPCOMING → CLOSED, same-status, CLOSED → ACTIVE (no reopen).
    await expect(
      service.changeAcademicSessionStatus({
        ...scope,
        academicSessionId: upcoming.id,
        body: { status: AcademicSessionStatus.CLOSED },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const activated = await service.changeAcademicSessionStatus({
      ...scope,
      academicSessionId: upcoming.id,
      body: { status: AcademicSessionStatus.ACTIVE },
    });
    expect(activated.status).toBe(AcademicSessionStatus.ACTIVE);

    await expect(
      service.changeAcademicSessionStatus({
        ...scope,
        academicSessionId: upcoming.id,
        body: { status: AcademicSessionStatus.ACTIVE },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(
      service.changeAcademicSessionStatus({
        ...scope,
        academicSessionId: upcoming.id,
        body: { status: AcademicSessionStatus.UPCOMING },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const closed = await service.changeAcademicSessionStatus({
      ...scope,
      academicSessionId: upcoming.id,
      body: { status: AcademicSessionStatus.CLOSED },
    });
    expect(closed.status).toBe(AcademicSessionStatus.CLOSED);
    expect(closed.closed_at_utc).not.toBeNull();
    expect(closed.closed_by_user_id).toBe(scope.actor.userId);

    await expect(
      service.changeAcademicSessionStatus({
        ...scope,
        academicSessionId: upcoming.id,
        body: { status: AcademicSessionStatus.ACTIVE },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    expect(await auditCodesFor(upcoming.id)).toEqual([
      "ACADEMIC_SESSION_CREATED",
      "ACADEMIC_SESSION_ACTIVATED",
      "ACADEMIC_SESSION_CLOSED",
    ]);

    const listed = await service.listAcademicSessions({
      ...scope,
      query: { status: AcademicSessionStatus.ACTIVE },
    });
    expect(listed.map((row) => row.session_label).sort()).toEqual([
      "2026/2027",
      "2026/2027 Part-Time",
    ]);
  });

  it("rejects end <= start at the service boundary too (AC-F12-02)", async () => {
    const scope = await seedTenant("SESS2");
    await expect(
      service.createAcademicSession({
        ...scope,
        body: {
          session_label: "2026/2027",
          start_date: "2027-07-31",
          end_date: "2026-10-01",
          status: AcademicSessionStatus.UPCOMING,
        },
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("cross-tenant denial (BR-01)", () => {
  it("another tenant cannot read, patch, parent under, or transition this tenant's structure", async () => {
    const a = await seedTenant("ISO1A");
    const b = await seedTenant("ISO1B");
    const faculty = await service.createFaculty({
      ...a,
      body: createFacultyBodySchema.parse({
        name: "Faculty of Engineering",
        code: "ENG",
      }),
    });
    const session = await service.createAcademicSession({
      ...a,
      body: createAcademicSessionBodySchema.parse({
        session_label: "2026/2027",
        start_date: "2026-10-01",
        end_date: "2027-07-31",
        status: AcademicSessionStatus.ACTIVE,
      }),
    });

    expect(await service.listFaculties({ ...b, query: {} })).toEqual([]);
    expect((await service.getProfile(b)).id).toBe(b.institutionId);

    await expect(
      service.updateFaculty({
        ...b,
        facultyId: faculty.id,
        body: updateFacultyBodySchema.parse({ name: "Hijacked Faculty" }),
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    await expect(
      service.createDepartment({
        ...b,
        body: createDepartmentBodySchema.parse({
          faculty_id: faculty.id,
          name: "Computer Engineering",
          code: "CPE",
        }),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    await expect(
      service.changeAcademicSessionStatus({
        ...b,
        academicSessionId: session.id,
        body: { status: AcademicSessionStatus.CLOSED },
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    // Tenant-context mismatch is denied before any query.
    await expect(
      service.listFaculties({
        institutionId: a.institutionId,
        tenantContext: b.tenantContext,
        query: {},
      }),
    ).rejects.toMatchObject({ code: "OUT_OF_ASSIGNMENT_SCOPE" });
  });
});
