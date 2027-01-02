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
import { DefenceScheduleService } from "../../../modules/coordinator/defence-schedule.service.js";
import { WorkspaceProgressService } from "../../../modules/coordinator/workspace-progress.service.js";

/**
 * Slice 6 Step 2 defence scheduling (F-49): schedule + notify
 * (AC-F49-01), reschedule (AC-F49-02), examiner/panel overlap block
 * vs venue warning (AC-F49-03, decision 9), final-submission gate
 * (decision 10), cancel-before-completion + recreate (decision 8),
 * coordinator completion (decision 11), CLOSED carve-out
 * (decision 20), archived/cross-scope, workspace live field,
 * parallel overlapping creates exactly-one.
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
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

async function seedUser(institutionId: string, code: string): Promise<string> {
  const tag = uniq(code);
  const row = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, 'ACTIVE', FALSE, FALSE) RETURNING id`,
    [institutionId, `${tag}/001`, `User ${tag}`, `${tag.toLowerCase()}@example.edu`],
  );
  return firstRow(row.rows).id;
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
    [`University ${tag}`, tag.toLowerCase().slice(0, 20), `${tag.toLowerCase()}@example.edu`],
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
    [institutionId, firstRow(faculty.rows).id, `Dept ${tag}`, tag.slice(0, 20)],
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
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [institutionId, `2026/2027-${tag}`, options.sessionStatus ?? "ACTIVE"],
  );
  const coordinatorId = await seedUser(institutionId, "COORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [
      institutionId,
      coordinatorId,
      firstRow(programme.rows).id,
      firstRow(session.rows).id,
      adminId,
    ],
  );
  return {
    institutionId,
    adminId,
    programmeId: firstRow(programme.rows).id,
    sessionId: firstRow(session.rows).id,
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

async function seedStudent(seed: Seed, projectId: string): Promise<string> {
  const userId = await seedUser(seed.institutionId, "STUD");
  const tag = uniq("MAT");
  await sql.query(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, cohort_status, arrangement_type, project_id,
        registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, 'ALLOCATED', 'INDIVIDUAL', $6, $7)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      userId,
      `${tag}/001`,
      projectId,
      seed.coordinatorId,
    ],
  );
  return userId;
}

async function seedSupervisor(seed: Seed, projectId: string): Promise<string> {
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
     VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      projectId,
      supervisorId,
      firstRow(record.rows).id,
      seed.coordinatorId,
    ],
  );
  return supervisorId;
}

async function seedPanel(seed: Seed): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO examination_panels
       (institution_id, programme_id, academic_session_id, panel_name,
        required_examiner_count, created_by_coordinator_id)
     VALUES ($1, $2, $3, $4, 2, $5) RETURNING id`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      `Panel ${uniq("P")}`,
      seed.coordinatorId,
    ],
  );
  return firstRow(row.rows).id;
}

async function seedExaminer(
  seed: Seed,
  projectId: string,
  panelId: string | null = null,
): Promise<string> {
  const examinerId = await seedUser(seed.institutionId, "EXAM");
  await sql.query(
    `INSERT INTO examiner_appointments
       (institution_id, programme_id, academic_session_id, project_id,
        panel_id, examiner_user_id, status, appointed_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      projectId,
      panelId,
      examinerId,
      seed.coordinatorId,
    ],
  );
  return examinerId;
}

async function appointExistingExaminer(
  seed: Seed,
  projectId: string,
  examinerId: string,
): Promise<void> {
  await sql.query(
    `INSERT INTO examiner_appointments
       (institution_id, programme_id, academic_session_id, project_id,
        examiner_user_id, status, appointed_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      projectId,
      examinerId,
      seed.coordinatorId,
    ],
  );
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

function makeDeps(): CoordinatorDependencies {
  return {
    prisma: db,
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(Buffer.alloc(32, 7).toString("base64")),
  };
}
function makeService(): DefenceScheduleService {
  return new DefenceScheduleService({ dependencies: makeDeps() });
}

function body(projectId: string, overrides: Record<string, unknown> = {}) {
  return {
    project_id: projectId,
    panel_id: null,
    defence_date: "2027-05-20",
    start_time: "2027-05-20T10:00:00+01:00",
    end_time: "2027-05-20T10:45:00+01:00",
    venue_location: "Engineering Lecture Theatre 2",
    instructions_notes: null,
    ...overrides,
  } as never;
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

async function counts(seed: Seed): Promise<{ audit: string[]; outbox: number }> {
  const audits = await sql.query<{ action_code: string }>(
    `SELECT action_code FROM audit_logs WHERE institution_id = $1 ORDER BY sequence_num`,
    [seed.institutionId],
  );
  const outbox = await sql.query<{ count: string }>(
    `SELECT count(*)::text AS count FROM transactional_outbox_events WHERE institution_id = $1`,
    [seed.institutionId],
  );
  return {
    audit: audits.rows.map((r) => r.action_code),
    outbox: Number(firstRow(outbox.rows).count),
  };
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

describe("defence scheduling (F-49)", () => {
  it("AC-F49-01: schedule notifies students+supervisor+examiners; workspace live, coordinator redacted; duplicate 409", async () => {
    const seed = await seedScope("DS1");
    const projectId = await seedProject(seed, "UNDER_EXAMINATION");
    const studentId = await seedStudent(seed, projectId);
    await seedStudent(seed, projectId);
    await seedSupervisor(seed, projectId);
    const panelId = await seedPanel(seed);
    await seedExaminer(seed, projectId, panelId);
    await seedExaminer(seed, projectId, panelId);
    const service = makeService();

    const schedule = await service.createSchedule({
      ...cmd(seed),
      body: body(projectId, {
        panel_id: panelId,
        instructions_notes: "Bring three printed copies",
      }),
    });
    expect(schedule.status).toBe("SCHEDULED");
    expect(schedule.defence_date).toBe("2027-05-20");
    expect(schedule.start_time_utc).toBe("2027-05-20T09:00:00.000Z");
    expect(schedule.institution_timezone).toBe("Africa/Lagos");
    expect(schedule.start_display).toContain("Africa/Lagos");
    expect(schedule.venue_location).toBe("Engineering Lecture Theatre 2");
    expect(schedule.warnings).toEqual([]);

    const after = await counts(seed);
    expect(after.audit).toEqual(["DEFENCE_SCHEDULED"]);
    // 2 students + supervisor + 2 examiners.
    expect(after.outbox).toBe(5);
    const payloads = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events WHERE institution_id = $1`,
      [seed.institutionId],
    );
    for (const row of payloads.rows) {
      expect(row.payload_jsonb["action"]).toBe("SCHEDULED");
      expect(row.payload_jsonb["venue_location"]).toBe(
        "Engineering Lecture Theatre 2",
      );
      expect(row.payload_jsonb["institution_timezone"]).toBe("Africa/Lagos");
      expect(JSON.stringify(row.payload_jsonb)).not.toContain("printed copies");
    }
    expect(
      payloads.rows.map((r) => r.payload_jsonb["recipient_kind"]).sort(),
    ).toEqual(["EXAMINER", "EXAMINER", "STUDENT", "STUDENT", "SUPERVISOR"]);
    const audit = await sql.query<{ resulting_state_jsonb: unknown }>(
      `SELECT resulting_state_jsonb FROM audit_logs WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(JSON.stringify(firstRow(audit.rows).resulting_state_jsonb)).not.toContain(
      "Lecture Theatre",
    );
    expect(JSON.stringify(firstRow(audit.rows).resulting_state_jsonb)).not.toContain(
      "printed",
    );

    await expectCode(
      service.createSchedule({ ...cmd(seed), body: body(projectId) }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );

    const workspaceService = new WorkspaceProgressService({
      dependencies: makeDeps(),
    });
    const studentView = await workspaceService.getProjectWorkspace({
      institutionId: seed.institutionId,
      tenantContext: {
        institutionId: seed.institutionId,
        isPlatformAdmin: false,
        activeRole: RoleCode.STUDENT,
        coordinatorAppointmentId: null,
      },
      actor: { userId: studentId, activeRole: RoleCode.STUDENT, ip: null },
      appointmentId: null,
      projectId,
    });
    expect(studentView.defence_schedule?.venue_location).toBe(
      "Engineering Lecture Theatre 2",
    );
    expect(studentView.defence_schedule?.instructions_notes).toBe(
      "Bring three printed copies",
    );
    const coordinatorView = await workspaceService.getProjectWorkspace({
      ...cmd(seed),
      projectId,
    });
    expect(coordinatorView.defence_schedule?.status).toBe("SCHEDULED");
    expect(coordinatorView.defence_schedule?.venue_location).toBeNull();
    expect(coordinatorView.defence_schedule?.instructions_notes).toBeNull();

    const listed = await service.listSchedules(cmd(seed));
    expect(listed.items).toHaveLength(1);
    const fetched = await service.getSchedule({
      ...cmd(seed),
      scheduleId: schedule.schedule_id,
    });
    expect(fetched.schedule_id).toBe(schedule.schedule_id);
  });

  it("AC-F49-02: reschedule flips RESCHEDULED + audit + notify; identical PATCH no-op", async () => {
    const seed = await seedScope("DS2");
    const projectId = await seedProject(seed);
    await seedStudent(seed, projectId);
    const service = makeService();
    const schedule = await service.createSchedule({
      ...cmd(seed),
      body: body(projectId, { venue_location: "ELT 2" }),
    });

    const moved = await service.updateSchedule({
      ...cmd(seed),
      scheduleId: schedule.schedule_id,
      body: {
        start_time: "2027-05-20T14:00:00+01:00",
        end_time: "2027-05-20T14:45:00+01:00",
        venue_location: "Computer Lab 1",
      },
    });
    expect(moved.status).toBe("RESCHEDULED");
    expect(moved.venue_location).toBe("Computer Lab 1");
    expect(moved.start_time_utc).toBe("2027-05-20T13:00:00.000Z");
    const afterMove = await counts(seed);
    expect(afterMove.audit).toEqual(["DEFENCE_SCHEDULED", "DEFENCE_RESCHEDULED"]);
    expect(afterMove.outbox).toBe(2);

    const noop = await service.updateSchedule({
      ...cmd(seed),
      scheduleId: schedule.schedule_id,
      body: {
        start_time: "2027-05-20T14:00:00+01:00",
        end_time: "2027-05-20T14:45:00+01:00",
        venue_location: "Computer Lab 1",
      },
    });
    expect(noop.status).toBe("RESCHEDULED");
    expect(await counts(seed)).toEqual(afterMove);

    // Venue-only change stays RESCHEDULED and notifies again.
    const venueOnly = await service.updateSchedule({
      ...cmd(seed),
      scheduleId: schedule.schedule_id,
      body: { venue_location: "Computer Lab 2" },
    });
    expect(venueOnly.status).toBe("RESCHEDULED");
    expect((await counts(seed)).outbox).toBe(3);
  });

  it("AC-F49-03: examiner and panel overlap block; venue overlap warns; adjacent slot ok", async () => {
    const seed = await seedScope("DS3");
    const p1 = await seedProject(seed, "UNDER_EXAMINATION");
    const p2 = await seedProject(seed, "UNDER_EXAMINATION");
    const p3 = await seedProject(seed, "UNDER_EXAMINATION");
    const panelId = await seedPanel(seed);
    const examinerId = await seedExaminer(seed, p1, panelId);
    await appointExistingExaminer(seed, p2, examinerId);
    const service = makeService();
    await service.createSchedule({
      ...cmd(seed),
      body: body(p1, { panel_id: panelId, venue_location: "Room A" }),
    });

    // Same examiner, overlapping, different room: blocked.
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(p2, {
          start_time: "2027-05-20T10:15:00+01:00",
          end_time: "2027-05-20T11:00:00+01:00",
          venue_location: "Room B",
        }),
      }),
      "DEFENCE_SCHEDULE_CONFLICT",
    );
    // Same panel, overlapping, no shared examiner: blocked.
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(p3, { panel_id: panelId, venue_location: "Room C" }),
      }),
      "DEFENCE_SCHEDULE_CONFLICT",
    );
    // Same venue (case-insensitive), no examiner/panel clash: warning only.
    const warned = await service.createSchedule({
      ...cmd(seed),
      body: body(p3, { venue_location: "room a" }),
    });
    expect(warned.warnings).toHaveLength(1);
    expect(warned.warnings[0]?.code).toBe("VENUE_OVERLAP");
    expect(warned.warnings[0]?.conflicting_project_id).toBe(p1);

    // Adjacent [10:45, 11:30) does not overlap [10:00, 10:45).
    const adjacent = await service.createSchedule({
      ...cmd(seed),
      body: body(p2, {
        start_time: "2027-05-20T10:45:00+01:00",
        end_time: "2027-05-20T11:30:00+01:00",
        venue_location: "Room A",
      }),
    });
    expect(adjacent.warnings).toEqual([]);
    // Rescheduling onto itself (venue change only) excludes self.
    const selfPatch = await service.updateSchedule({
      ...cmd(seed),
      scheduleId: adjacent.schedule_id,
      body: { instructions_notes: "Slides on USB" },
    });
    expect(selfPatch.warnings).toEqual([]);
  });

  it("gates: before final, approved, session bounds, timing, cross-scope", async () => {
    const seed = await seedScope("DS4");
    const service = makeService();
    const early = await seedProject(seed, "ACTIVE_SUPERVISION");
    await expectCode(
      service.createSchedule({ ...cmd(seed), body: body(early) }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );
    const approved = await seedProject(seed, "RESULTS_APPROVED");
    await expectCode(
      service.createSchedule({ ...cmd(seed), body: body(approved) }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );
    const projectId = await seedProject(seed);
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(projectId, {
          defence_date: "2027-07-01",
          start_time: "2027-07-01T10:00:00+01:00",
          end_time: "2027-07-01T10:45:00+01:00",
        }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(projectId, { end_time: "2027-05-20T10:00:00+01:00" }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(projectId, { end_time: "2027-05-20T19:00:00+01:00" }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(projectId, { defence_date: "2027-05-21" }),
      }),
      "VALIDATION_ERROR",
    );

    const other = await seedScope("DS4B");
    const otherProject = await seedProject(other);
    const otherPanel = await seedPanel(other);
    await expectCode(
      service.createSchedule({ ...cmd(seed), body: body(otherProject) }),
      "RESOURCE_NOT_FOUND",
    );
    await expectCode(
      service.createSchedule({
        ...cmd(seed),
        body: body(projectId, { panel_id: otherPanel }),
      }),
      "VALIDATION_ERROR",
    );
    const schedule = await service.createSchedule({
      ...cmd(seed),
      body: body(projectId),
    });
    await expectCode(
      service.getSchedule({ ...cmd(other), scheduleId: schedule.schedule_id }),
      "RESOURCE_NOT_FOUND",
    );
    await expectCode(
      service.updateSchedule({
        ...cmd(other),
        scheduleId: schedule.schedule_id,
        body: { venue_location: "Elsewhere Hall" },
      }),
      "RESOURCE_NOT_FOUND",
    );
    // Reschedule blocked after results approval (FR-167).
    await sql.query(
      `UPDATE projects SET lifecycle_status = 'RESULTS_APPROVED',
         result_approval_status = 'APPROVED_READY_FOR_PUBLICATION'
       WHERE id = $1`,
      [projectId],
    );
    await expectCode(
      service.updateSchedule({
        ...cmd(seed),
        scheduleId: schedule.schedule_id,
        body: { venue_location: "Elsewhere Hall" },
      }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );
    await expectCode(
      service.deleteSchedule({ ...cmd(seed), scheduleId: schedule.schedule_id }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );
  });

  it("cancel + recreate; complete gates, idempotent, then immutable", async () => {
    const seed = await seedScope("DS5");
    const projectId = await seedProject(seed);
    await seedStudent(seed, projectId);
    const service = makeService();
    const schedule = await service.createSchedule({
      ...cmd(seed),
      body: body(projectId),
    });
    // Future defence cannot be completed before it starts.
    await expectCode(
      service.completeSchedule({ ...cmd(seed), scheduleId: schedule.schedule_id }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );

    const cancelled = await service.deleteSchedule({
      ...cmd(seed),
      scheduleId: schedule.schedule_id,
    });
    expect(cancelled.schedule_id).toBe(schedule.schedule_id);
    expect((await counts(seed)).audit).toEqual([
      "DEFENCE_SCHEDULED",
      "DEFENCE_CANCELLED",
    ]);
    await expectCode(
      service.getSchedule({ ...cmd(seed), scheduleId: schedule.schedule_id }),
      "RESOURCE_NOT_FOUND",
    );

    // Recreate in the past (within session) and complete it.
    const recreated = await service.createSchedule({
      ...cmd(seed),
      body: body(projectId, {
        defence_date: "2026-12-15",
        start_time: "2026-12-15T10:00:00+01:00",
        end_time: "2026-12-15T10:45:00+01:00",
      }),
    });
    const completed = await service.completeSchedule({
      ...cmd(seed),
      scheduleId: recreated.schedule_id,
    });
    expect(completed.status).toBe("COMPLETED");
    const afterComplete = await counts(seed);
    expect(afterComplete.audit).toEqual([
      "DEFENCE_SCHEDULED",
      "DEFENCE_CANCELLED",
      "DEFENCE_SCHEDULED",
      "DEFENCE_COMPLETED",
    ]);
    // Idempotent second complete: no audit/notification.
    const again = await service.completeSchedule({
      ...cmd(seed),
      scheduleId: recreated.schedule_id,
    });
    expect(again.status).toBe("COMPLETED");
    expect(await counts(seed)).toEqual(afterComplete);

    await expectCode(
      service.updateSchedule({
        ...cmd(seed),
        scheduleId: recreated.schedule_id,
        body: { venue_location: "Elsewhere Hall" },
      }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );
    await expectCode(
      service.deleteSchedule({ ...cmd(seed), scheduleId: recreated.schedule_id }),
      "DEFENCE_SCHEDULE_STATE_CONFLICT",
    );
  });

  it("CLOSED session writable (decision 20); archived blocked; parallel overlap exactly-one", async () => {
    const closed = await seedScope("DS6", { sessionStatus: "CLOSED" });
    const closedProject = await seedProject(closed);
    const service = makeService();
    const created = await service.createSchedule({
      ...cmd(closed),
      body: body(closedProject),
    });
    expect(created.status).toBe("SCHEDULED");

    const archived = await seedScope("DS7", { programmeStatus: "ARCHIVED" });
    const archivedProject = await seedProject(archived);
    await expectCode(
      service.createSchedule({ ...cmd(archived), body: body(archivedProject) }),
      "PROGRAMME_ARCHIVED",
    );

    const seed = await seedScope("DS8");
    const p1 = await seedProject(seed, "UNDER_EXAMINATION");
    const p2 = await seedProject(seed, "UNDER_EXAMINATION");
    const examinerId = await seedExaminer(seed, p1);
    await appointExistingExaminer(seed, p2, examinerId);
    const results = await Promise.allSettled([
      service.createSchedule({
        ...cmd(seed),
        body: body(p1, { venue_location: "Room A" }),
      }),
      service.createSchedule({
        ...cmd(seed),
        body: body(p2, { venue_location: "Room B" }),
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(
      ((rejected[0] as PromiseRejectedResult).reason as AppError).code,
    ).toBe("DEFENCE_SCHEDULE_CONFLICT");
    const rows = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM defence_schedules WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(firstRow(rows.rows).count).toBe("1");
  });
});
