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
import type { CoordinatorDependencies } from "../../../modules/coordinator/deps.js";
import { ExaminerAppointmentService } from "../../../modules/coordinator/examiner-appointment.service.js";

/**
 * Slice 6 Step 1 examiner appointment (F-46–F-48): panel creation,
 * appointment + PENDING assessment + UNDER_EXAMINATION (FR-156,
 * decision 13), BR-16 current/former supervisor block (AC-F48-01),
 * eligibility (decision 5), bulk all-or-nothing (FR-155), removal
 * discarding drafts and blocked after submit (FR-157, decision 7,
 * AC-F46-02), CLOSED carve-out (decision 20), cross-scope 404.
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_admin_password";
const POSTGRES_DB = "clario";

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let counter = 0;

function uniq(prefix: string): string {
  counter += 1;
  return `${prefix}${String(counter)}`;
}
function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected a row");
  return row;
}

interface Seed {
  institutionId: string;
  adminId: string;
  programmeId: string;
  sessionId: string;
  departmentId: string;
  coordinatorId: string;
  appointmentId: string;
}

async function seedUser(
  institutionId: string,
  code: string,
  status = "ACTIVE",
): Promise<string> {
  const tag = uniq(code);
  const row = await sql.query<{ id: string }>(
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
  return firstRow(row.rows).id;
}

async function seedRole(
  seed: Seed,
  userId: string,
  role: string,
  status = "ACTIVE",
): Promise<void> {
  await sql.query(
    `INSERT INTO user_role_assignments
       (institution_id, user_id, role_code, status, assigned_by_user_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [seed.institutionId, userId, role, status, seed.adminId],
  );
}

async function seedScope(
  code: string,
  options: { sessionStatus?: string; programmeStatus?: string } = {},
): Promise<Seed> {
  const tag = uniq(code);
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status, timezone_iana)
     VALUES ($1, $2, 'Contact', $3, 'ACTIVE', 'Africa/Lagos') RETURNING id`,
    [
      `University ${tag}`,
      tag.toLowerCase().slice(0, 20),
      `${tag.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const adminId = await seedUser(institutionId, "ADMIN");
  const faculty = await sql.query<{ id: string }>(
    `INSERT INTO faculties (institution_id, name, code, status)
     VALUES ($1, $2, $3, 'ACTIVE') RETURNING id`,
    [institutionId, `Faculty ${tag}`, `F${tag}`.slice(0, 20)],
  );
  const department = await sql.query<{ id: string }>(
    `INSERT INTO departments (institution_id, faculty_id, name, code, status)
     VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
    [
      institutionId,
      firstRow(faculty.rows).id,
      `Dept ${tag}`,
      tag.slice(0, 20),
    ],
  );
  const departmentId = firstRow(department.rows).id;
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes
       (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      institutionId,
      firstRow(faculty.rows).id,
      departmentId,
      `Prog ${tag}`,
      tag.slice(0, 20),
      options.programmeStatus ?? "ACTIVE",
    ],
  );
  const programmeId = firstRow(programme.rows).id;
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [institutionId, `2026/2027-${tag}`, options.sessionStatus ?? "ACTIVE"],
  );
  const sessionId = firstRow(session.rows).id;
  const coordinatorId = await seedUser(institutionId, "COORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [institutionId, coordinatorId, programmeId, sessionId, adminId],
  );
  return {
    institutionId,
    adminId,
    programmeId,
    sessionId,
    departmentId,
    coordinatorId,
    appointmentId: firstRow(appointment.rows).id,
  };
}

async function seedProject(
  seed: Seed,
  lifecycle = "FINAL_SUBMITTED",
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, lifecycle_status)
     VALUES ($1, $2, $3, 'INDIVIDUAL', 'Approved topic', $4) RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId, lifecycle],
  );
  return firstRow(row.rows).id;
}

async function seedExaminer(seed: Seed): Promise<string> {
  const id = await seedUser(seed.institutionId, "EXAM");
  await seedRole(seed, id, "PROJECT_EXAMINER");
  return id;
}

async function seedSupervisorHistory(
  seed: Seed,
  projectId: string,
  status: string,
): Promise<string> {
  const supervisorId = await seedUser(seed.institutionId, "SUPER");
  const record = await sql.query<{ id: string }>(
    `INSERT INTO supervisor_records
       (institution_id, user_id, primary_department_id, academic_title,
        eligibility_status)
     VALUES ($1, $2, $3, 'Dr.', 'AVAILABLE') RETURNING id`,
    [seed.institutionId, supervisorId, seed.departmentId],
  );
  await sql.query(
    `INSERT INTO project_supervision_history
       (institution_id, programme_id, academic_session_id, project_id,
        supervisor_user_id, supervisor_record_id, assignment_status,
        assigned_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      projectId,
      supervisorId,
      firstRow(record.rows).id,
      status,
      seed.coordinatorId,
    ],
  );
  return supervisorId;
}

function cmd(seed: Seed) {
  const tenantContext: TenantContext = {
    institutionId: seed.institutionId,
    isPlatformAdmin: false,
    activeRole: RoleCode.PROJECT_COORDINATOR,
    coordinatorAppointmentId: seed.appointmentId,
  };
  return {
    institutionId: seed.institutionId,
    tenantContext,
    actor: {
      userId: seed.coordinatorId,
      activeRole: RoleCode.PROJECT_COORDINATOR,
      ip: "127.0.0.1",
    },
    appointmentId: seed.appointmentId,
  };
}

function makeService(): ExaminerAppointmentService {
  const dependencies: CoordinatorDependencies = {
    prisma: db,
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(
      Buffer.alloc(32, 7).toString("base64"),
    ),
  };
  return new ExaminerAppointmentService({ dependencies });
}

async function expectCode(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}`);
}

beforeAll(async () => {
  container = await new GenericContainer("postgres:16")
    .withEnvironment({ POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB })
    .withExposedPorts(5432)
    .withWaitStrategy(
      Wait.forLogMessage(/database system is ready to accept connections/, 2),
    )
    .start();
  const connectionString = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${container.getHost()}:${String(container.getMappedPort(5432))}/${POSTGRES_DB}`;
  sql = new Client({ connectionString });
  await sql.connect();
  const migrations = (await readdir(MIGRATIONS_DIR, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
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

describe("examiner appointment (F-46–F-48)", () => {
  it("AC-F46-01: panel + appoint two examiners; PENDING assessments; UNDER_EXAMINATION; audit + outbox", async () => {
    const seed = await seedScope("EA1");
    const projectId = await seedProject(seed);
    const service = makeService();
    const panel = await service.createPanel({
      ...cmd(seed),
      body: { panel_name: "Panel A", required_examiner_count: 2 },
    });
    expect(panel.required_examiner_count).toBe(2);
    await expectCode(
      service.createPanel({
        ...cmd(seed),
        body: { panel_name: "panel a", required_examiner_count: 1 },
      }),
      "VALIDATION_ERROR",
    );

    const e1 = await seedExaminer(seed);
    const e2 = await seedExaminer(seed);
    const result = await service.appointExaminers({
      ...cmd(seed),
      projectId,
      body: { examiner_user_ids: [e1, e2], panel_id: panel.panel_id },
    });
    expect(result.appointed_count).toBe(2);
    expect(result.required_examiner_count).toBe(2);
    expect(result.active_examiner_count).toBe(2);
    expect(
      result.appointments.every(
        (a) => a.assessment_status === "PENDING" && a.status === "ACTIVE",
      ),
    ).toBe(true);

    const project = await sql.query<{
      lifecycle_status: string;
      required_examiner_panel_size: number;
    }>(
      `SELECT lifecycle_status, required_examiner_panel_size FROM projects WHERE id = $1`,
      [projectId],
    );
    expect(firstRow(project.rows).lifecycle_status).toBe("UNDER_EXAMINATION");
    expect(firstRow(project.rows).required_examiner_panel_size).toBe(2);

    const audits = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE institution_id = $1 ORDER BY sequence_num`,
      [seed.institutionId],
    );
    expect(audits.rows.map((r) => r.action_code)).toEqual([
      "EXAMINATION_PANEL_CREATED",
      "EXAMINER_APPOINTED",
      "EXAMINER_APPOINTED",
    ]);
    const outbox = await sql.query<{ event_type: string }>(
      `SELECT event_type FROM transactional_outbox_events WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(outbox.rows).toHaveLength(2);
    expect(
      outbox.rows.every(
        (r) => r.event_type === "EXAMINER_APPOINTMENT_NOTIFICATION",
      ),
    ).toBe(true);

    const listed = await service.listProjectExaminers({
      ...cmd(seed),
      projectId,
    });
    expect(listed.active_examiner_count).toBe(2);
    const panels = await service.listPanels(cmd(seed));
    expect(panels.items[0]?.active_appointment_count).toBe(2);
  });

  it("AC-F48-01: current and former supervisors blocked BR-16; eligibility gates", async () => {
    const seed = await seedScope("EA2");
    const projectId = await seedProject(seed);
    const service = makeService();
    const current = await seedSupervisorHistory(seed, projectId, "ACTIVE");
    await seedRole(seed, current, "PROJECT_EXAMINER");
    await expectCode(
      service.appointExaminers({
        ...cmd(seed),
        projectId,
        body: { examiner_user_ids: [current], panel_id: null },
      }),
      "BR_16_EXAMINER_SUPERVISOR_CONFLICT",
    );

    const project2 = await seedProject(seed);
    const former = await seedSupervisorHistory(
      seed,
      project2,
      "REASSIGNED_HISTORICAL",
    );
    await seedRole(seed, former, "PROJECT_EXAMINER");
    await expectCode(
      service.appointExaminers({
        ...cmd(seed),
        projectId: project2,
        body: { examiner_user_ids: [former], panel_id: null },
      }),
      "BR_16_EXAMINER_SUPERVISOR_CONFLICT",
    );

    const noRole = await seedUser(seed.institutionId, "NOROLE");
    await expectCode(
      service.appointExaminers({
        ...cmd(seed),
        projectId,
        body: { examiner_user_ids: [noRole], panel_id: null },
      }),
      "VALIDATION_ERROR",
    );
    const inactive = await seedUser(seed.institutionId, "INACT", "DEACTIVATED");
    await seedRole(seed, inactive, "PROJECT_EXAMINER");
    await expectCode(
      service.appointExaminers({
        ...cmd(seed),
        projectId,
        body: { examiner_user_ids: [inactive], panel_id: null },
      }),
      "VALIDATION_ERROR",
    );
    // Nothing was appointed by the failed calls.
    const count = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM examiner_appointments WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(firstRow(count.rows).count).toBe("0");
  });

  it("bulk assign-examiner all-or-nothing; duplicate ACTIVE rejected; lifecycle gate", async () => {
    const seed = await seedScope("EA3");
    const p1 = await seedProject(seed);
    const p2 = await seedProject(seed);
    const early = await seedProject(seed, "ACTIVE_SUPERVISION");
    const examiner = await seedExaminer(seed);
    const service = makeService();

    await expectCode(
      service.assignExaminer({
        ...cmd(seed),
        body: {
          examiner_user_id: examiner,
          project_ids: [p1, early],
          panel_id: null,
        },
      }),
      "EXAMINER_APPOINTMENT_STATE_CONFLICT",
    );
    const none = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM examiner_appointments WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(firstRow(none.rows).count).toBe("0");

    const result = await service.assignExaminer({
      ...cmd(seed),
      body: { examiner_user_id: examiner, project_ids: [p1, p2], panel_id: null },
    });
    expect(result.appointed_count).toBe(2);
    await expectCode(
      service.appointExaminers({
        ...cmd(seed),
        projectId: p1,
        body: { examiner_user_ids: [examiner], panel_id: null },
      }),
      "VALIDATION_ERROR",
    );
  });

  it("AC-F46-02: removal discards draft, reappoint allowed; submitted removal blocked", async () => {
    const seed = await seedScope("EA4");
    const projectId = await seedProject(seed);
    const examiner = await seedExaminer(seed);
    const service = makeService();
    const appointed = await service.appointExaminers({
      ...cmd(seed),
      projectId,
      body: { examiner_user_ids: [examiner], panel_id: null },
    });
    const appointmentId = firstRow(appointed.appointments).appointment_id;
    await sql.query(
      `UPDATE examiner_assessments SET status = 'DRAFT' WHERE examiner_appointment_id = $1`,
      [appointmentId],
    );
    const removed = await service.removeExaminer({
      ...cmd(seed),
      projectId,
      examinerAppointmentId: appointmentId,
      body: { reason: "Examiner unavailable for the defence window" },
    });
    expect(removed.status).toBe("REMOVED");
    expect(removed.assessment_status).toBeNull();
    const drafts = await sql.query(
      `SELECT id FROM examiner_assessments WHERE examiner_appointment_id = $1`,
      [appointmentId],
    );
    expect(drafts.rows).toHaveLength(0);
    await expectCode(
      service.removeExaminer({
        ...cmd(seed),
        projectId,
        examinerAppointmentId: appointmentId,
        body: { reason: "Removing the same appointment twice" },
      }),
      "EXAMINER_APPOINTMENT_STATE_CONFLICT",
    );

    // Reappointment after removal creates a fresh ACTIVE row.
    const again = await service.appointExaminers({
      ...cmd(seed),
      projectId,
      body: { examiner_user_ids: [examiner], panel_id: null },
    });
    const secondId = firstRow(again.appointments).appointment_id;
    expect(secondId).not.toBe(appointmentId);
    await sql.query(
      `UPDATE examiner_assessments SET status = 'SUBMITTED', submitted_at = NOW()
        WHERE examiner_appointment_id = $1`,
      [secondId],
    );
    await expectCode(
      service.removeExaminer({
        ...cmd(seed),
        projectId,
        examinerAppointmentId: secondId,
        body: { reason: "Trying to remove after submission" },
      }),
      "EXAMINER_APPOINTMENT_STATE_CONFLICT",
    );
  });

  it("CLOSED session writable (decision 20); archived programme and cross-scope blocked", async () => {
    const closed = await seedScope("EA5", { sessionStatus: "CLOSED" });
    const closedProject = await seedProject(closed);
    const closedExaminer = await seedExaminer(closed);
    const service = makeService();
    const result = await service.appointExaminers({
      ...cmd(closed),
      projectId: closedProject,
      body: { examiner_user_ids: [closedExaminer], panel_id: null },
    });
    expect(result.appointed_count).toBe(1);

    const archived = await seedScope("EA6", { programmeStatus: "ARCHIVED" });
    const archivedProject = await seedProject(archived);
    const archivedExaminer = await seedExaminer(archived);
    await expectCode(
      service.appointExaminers({
        ...cmd(archived),
        projectId: archivedProject,
        body: { examiner_user_ids: [archivedExaminer], panel_id: null },
      }),
      "PROGRAMME_ARCHIVED",
    );

    // Project from another scope reads as not found.
    await expectCode(
      service.appointExaminers({
        ...cmd(closed),
        projectId: archivedProject,
        body: { examiner_user_ids: [closedExaminer], panel_id: null },
      }),
      "RESOURCE_NOT_FOUND",
    );
  });
});
