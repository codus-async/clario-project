import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { Client } from "pg";
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "../../../generated/prisma/client.js";
import { appendAuditRecord } from "../../../infrastructure/audit/audit-writer.js";
import { withInstitutionScopeTransaction } from "../../../infrastructure/database/tenant-transaction.js";
import { DeadlineSchedulerService } from "../../../modules/workspace/deadline-scheduler.service.js";

/**
 * Slice 5 Step 8 reminders/overdue scheduler (F-40/F-41/F-79/F-80):
 * AC-F40-01 reminder dispatch, AC-F40-02 suppression after formal
 * submission, AC-F41-01 overdue flag + alerts, catch-up exactly
 * once (FR-275), stale-deadline supersession (FR-274), closed
 * session and subscription-restricted silence (decision 20).
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const HOUR = 3_600_000;

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let counter = 0;
let clock = new Date();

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
  programmeId: string;
  sessionId: string;
  projectId: string;
  ownerId: string;
  supervisorId: string;
  coordinatorId: string;
  milestoneId: string;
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

async function seedProject(options: {
  deadline: Date;
  progressState?: string;
  sessionStatus?: string;
}): Promise<Seed> {
  const tag = uniq("SCH");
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
    `INSERT INTO programmes (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE') RETURNING id`,
    [institutionId, firstRow(faculty.rows).id, departmentId, `Prog ${tag}`, tag.slice(0, 20)],
  );
  const programmeId = firstRow(programme.rows).id;
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [institutionId, `2026/2027-${tag}`, options.sessionStatus ?? "ACTIVE"],
  );
  const sessionId = firstRow(session.rows).id;
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, lifecycle_status)
     VALUES ($1, $2, $3, 'INDIVIDUAL', 'Approved topic title', 'ACTIVE_SUPERVISION')
     RETURNING id`,
    [institutionId, programmeId, sessionId],
  );
  const projectId = firstRow(project.rows).id;
  const ownerId = await seedUser(institutionId, "OWNER");
  await sql.query(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, cohort_status, arrangement_type, project_id,
        registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, 'ALLOCATED', 'INDIVIDUAL', $6, $7)`,
    [institutionId, programmeId, sessionId, ownerId, `${tag}/1`, projectId, adminId],
  );
  const supervisorId = await seedUser(institutionId, "SUPER");
  const record = await sql.query<{ id: string }>(
    `INSERT INTO supervisor_records
       (institution_id, user_id, primary_department_id, academic_title)
     VALUES ($1, $2, $3, 'Dr.') RETURNING id`,
    [institutionId, supervisorId, departmentId],
  );
  await sql.query(
    `INSERT INTO project_supervision_history
       (institution_id, programme_id, academic_session_id, project_id,
        supervisor_user_id, supervisor_record_id, assignment_status,
        assigned_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7)`,
    [institutionId, programmeId, sessionId, projectId, supervisorId, firstRow(record.rows).id, adminId],
  );
  const coordinatorId = await seedUser(institutionId, "COORD");
  await sql.query(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5)`,
    [institutionId, coordinatorId, programmeId, sessionId, adminId],
  );
  const milestone = await sql.query<{ id: string }>(
    `INSERT INTO programme_milestones
       (institution_id, programme_id, academic_session_id, sequence_number,
        title, milestone_type, description_and_requirements,
        permitted_extensions, programme_deadline_utc, created_by_coordinator_id)
     VALUES ($1,$2,$3,1,'Chapter One','INTERIM','Requirements.',$4,$5,$6)
     RETURNING id`,
    [institutionId, programmeId, sessionId, ["pdf", "docx"], options.deadline, coordinatorId],
  );
  const milestoneId = firstRow(milestone.rows).id;
  await sql.query(
    `INSERT INTO project_milestone_states
       (institution_id, project_id, milestone_id, sequence_number,
        progress_state, effective_deadline_utc, is_overdue)
     VALUES ($1,$2,$3,1,$4,$5,FALSE)`,
    [
      institutionId,
      projectId,
      milestoneId,
      options.progressState ?? "IN_PROGRESS_NOT_SUBMITTED",
      options.deadline,
    ],
  );
  return {
    institutionId,
    programmeId,
    sessionId,
    projectId,
    ownerId,
    supervisorId,
    coordinatorId,
    milestoneId,
  };
}

function scheduler(): DeadlineSchedulerService {
  return new DeadlineSchedulerService({
    listInstitutions: () =>
      db.institutions.findMany({
        select: { id: true, name: true, timezone_iana: true },
      }),
    runInInstitutionScopeTransaction: (institutionId, handler) =>
      withInstitutionScopeTransaction(institutionId, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    now: () => clock,
  });
}

async function outboxCount(seed: Seed, eventType: string): Promise<number> {
  const rows = await sql.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM transactional_outbox_events
     WHERE institution_id = $1 AND event_type = $2`,
    [seed.institutionId, eventType],
  );
  return Number(firstRow(rows.rows).count);
}

async function jobRows(
  seed: Seed,
): Promise<{ job_type: string; status: string }[]> {
  const rows = await sql.query<{ job_type: string; status: string }>(
    `SELECT job_type, status FROM scheduled_deadline_jobs
     WHERE institution_id = $1 ORDER BY job_type`,
    [seed.institutionId],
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

describe("deadline scheduler (F-40/F-41/F-79/F-80)", () => {
  it("catch-up reminder to student + supervisor, exactly once (AC-F40-01, FR-275)", async () => {
    clock = new Date();
    const seed = await seedProject({
      deadline: new Date(clock.getTime() + 12 * HOUR),
    });
    const first = await scheduler().sweepDueDeadlineJobs();
    expect(first.remindersDispatched).toBeGreaterThanOrEqual(1);
    expect(await outboxCount(seed, "DEADLINE_REMINDER_NOTIFICATION")).toBe(2);
    const jobs = await jobRows(seed);
    expect(jobs).toContainEqual({ job_type: "REMINDER_24H", status: "TRIGGERED" });
    expect(jobs).toContainEqual({ job_type: "OVERDUE_DETECTION", status: "SCHEDULED" });

    await scheduler().sweepDueDeadlineJobs();
    expect(await outboxCount(seed, "DEADLINE_REMINDER_NOTIFICATION")).toBe(2);
  });

  it("suppresses reminders after formal submission (AC-F40-02)", async () => {
    clock = new Date();
    const deadline = new Date(clock.getTime() + 12 * HOUR);
    const seed = await seedProject({
      deadline,
      progressState: "SUBMITTED_AWAITING_REVIEW",
    });
    await sql.query(
      `INSERT INTO scheduled_deadline_jobs
         (institution_id, project_id, milestone_id, effective_deadline_utc,
          job_type, scheduled_trigger_utc, status)
       VALUES ($1,$2,$3,$4,'REMINDER_24H',$5,'SCHEDULED')`,
      [seed.institutionId, seed.projectId, seed.milestoneId, deadline, new Date(clock.getTime() - HOUR)],
    );
    await scheduler().sweepDueDeadlineJobs();
    expect(await outboxCount(seed, "DEADLINE_REMINDER_NOTIFICATION")).toBe(0);
    expect(await jobRows(seed)).toContainEqual({
      job_type: "REMINDER_24H",
      status: "SUPPRESSED_SUBMITTED",
    });
  });

  it("marks overdue and alerts student + supervisor + coordinator once (AC-F41-01)", async () => {
    clock = new Date();
    const seed = await seedProject({
      deadline: new Date(clock.getTime() - HOUR),
    });
    await scheduler().sweepDueDeadlineJobs();
    const state = await sql.query<{
      is_overdue: boolean;
      overdue_detected_at: Date | null;
    }>(
      `SELECT is_overdue, overdue_detected_at FROM project_milestone_states
       WHERE project_id = $1`,
      [seed.projectId],
    );
    expect(firstRow(state.rows).is_overdue).toBe(true);
    expect(firstRow(state.rows).overdue_detected_at).not.toBeNull();
    expect(await outboxCount(seed, "OVERDUE_ALERT_NOTIFICATION")).toBe(3);
    // Stale reminder thresholds do not burst after the deadline.
    expect(await outboxCount(seed, "DEADLINE_REMINDER_NOTIFICATION")).toBe(0);
    const audit = await sql.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM audit_logs
       WHERE institution_id = $1 AND action_code = 'MILESTONE_OVERDUE_DETECTED'
         AND actor_role = 'SYSTEM'`,
      [seed.institutionId],
    );
    expect(Number(firstRow(audit.rows).count)).toBe(1);

    await scheduler().sweepDueDeadlineJobs();
    expect(await outboxCount(seed, "OVERDUE_ALERT_NOTIFICATION")).toBe(3);
  });

  it("supersedes jobs for a moved deadline (FR-274)", async () => {
    clock = new Date();
    const seed = await seedProject({
      deadline: new Date(clock.getTime() + 2 * 24 * HOUR),
    });
    await sql.query(
      `INSERT INTO scheduled_deadline_jobs
         (institution_id, project_id, milestone_id, effective_deadline_utc,
          job_type, scheduled_trigger_utc, status)
       VALUES ($1,$2,$3,$4,'REMINDER_24H',$5,'SCHEDULED')`,
      [
        seed.institutionId,
        seed.projectId,
        seed.milestoneId,
        new Date(clock.getTime() + 12 * HOUR),
        new Date(clock.getTime() - HOUR),
      ],
    );
    await scheduler().sweepDueDeadlineJobs();
    const jobs = await jobRows(seed);
    expect(jobs).toContainEqual({
      job_type: "REMINDER_24H",
      status: "SUPERSEDED_BY_EXTENSION",
    });
  });

  it("closed session: no alerts, jobs superseded (decision 20)", async () => {
    clock = new Date();
    const deadline = new Date(clock.getTime() - HOUR);
    const seed = await seedProject({ deadline, sessionStatus: "CLOSED" });
    await sql.query(
      `INSERT INTO scheduled_deadline_jobs
         (institution_id, project_id, milestone_id, effective_deadline_utc,
          job_type, scheduled_trigger_utc, status)
       VALUES ($1,$2,$3,$4,'OVERDUE_DETECTION',$4,'SCHEDULED')`,
      [seed.institutionId, seed.projectId, seed.milestoneId, deadline],
    );
    await scheduler().sweepDueDeadlineJobs();
    expect(await outboxCount(seed, "OVERDUE_ALERT_NOTIFICATION")).toBe(0);
    expect(await jobRows(seed)).toContainEqual({
      job_type: "OVERDUE_DETECTION",
      status: "SUPERSEDED_BY_EXTENSION",
    });
  });

  it("subscription-restricted institution: sweep is silent", async () => {
    clock = new Date();
    const seed = await seedProject({
      deadline: new Date(clock.getTime() - HOUR),
    });
    const tag = uniq("PLAN");
    const plan = await sql.query<{ id: string }>(
      `INSERT INTO subscription_plans
         (plan_code, plan_name, price_kobo, billing_interval, billing_duration_days, max_user_capacity, status)
       VALUES ($1,$2,100000,'ANNUAL',365,500,'ACTIVE') RETURNING id`,
      [tag, `Plan ${tag}`],
    );
    await sql.query(
      `INSERT INTO institutional_subscriptions
         (institution_id, plan_id, contracted_price_kobo, contracted_max_users,
          subscription_status, billing_legal_name, billing_email)
       VALUES ($1,$2,100000,500,'EXPIRED','University','billing@example.edu')`,
      [seed.institutionId, firstRow(plan.rows).id],
    );
    await scheduler().sweepDueDeadlineJobs();
    expect(await outboxCount(seed, "OVERDUE_ALERT_NOTIFICATION")).toBe(0);
    expect(await jobRows(seed)).toEqual([]);
  });
});
