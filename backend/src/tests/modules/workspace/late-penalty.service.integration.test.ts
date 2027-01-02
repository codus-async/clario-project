import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { LatePenaltyCalculationMode, RoleCode } from "@clario/shared-contracts";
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
import { LocalFsStorageAdapter } from "../../../infrastructure/storage/local-fs-storage.js";
import { BypassMalwareScanner } from "../../../infrastructure/storage/malware-scanner.js";
import {
  DocumentService,
  type WorkspaceDependencies,
} from "../../../modules/workspace/document.service.js";
import { LatePenaltyService } from "../../../modules/workspace/late-penalty.service.js";
import { SubmissionService } from "../../../modules/workspace/submission.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 5 Step 7 late penalties (F-44): policy config (FR-148),
 * calculation in the submission transaction (FR-149, AC-F44-01),
 * justified override/waive (FR-150, AC-F44-02/03), audit previous/
 * resulting values (FR-151), non-retroactive rule changes
 * (decision 17), closed-session and cross-scope denial.
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const PDF_BYTES = Buffer.from("%PDF-1.7\n%chapter-one\n", "ascii");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let storageRoot: string;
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
  programmeId: string;
  sessionId: string;
  projectId: string;
  ownerId: string;
  memberId: string;
  supervisorId: string;
  formerSupervisorId: string;
  coordinatorId: string;
  appointmentId: string;
  milestone1Id: string;
  milestone2Id: string;
  groupId: string;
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

async function seedProject(
  code: string,
  options: {
    group?: boolean;
    sessionStatus?: string;
    milestone1Deadline?: Date;
    milestone1Extensions?: string[];
    topicApproved?: boolean;
  } = {},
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
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE_SUPERVISION') RETURNING id`,
    [
      institutionId,
      programmeId,
      sessionId,
      options.group === true ? "GROUP" : "INDIVIDUAL",
      options.topicApproved === false ? null : "Approved topic title",
    ],
  );
  const projectId = firstRow(project.rows).id;

  const ownerId = await seedUser(institutionId, "OWNER");
  const memberId = await seedUser(institutionId, "MEMBER");
  const registrations: string[] = [];
  for (const [index, userId] of [ownerId, memberId].entries()) {
    if (index === 1 && options.group !== true) break;
    const registration = await sql.query<{ id: string }>(
      `INSERT INTO student_project_registrations
         (institution_id, programme_id, academic_session_id, student_user_id,
          matriculation_number, cohort_status, arrangement_type, project_id,
          registered_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, 'ALLOCATED', $6, $7, $8) RETURNING id`,
      [
        institutionId,
        programmeId,
        sessionId,
        userId,
        `${tag}/${String(index + 1)}`,
        options.group === true ? "GROUP" : "INDIVIDUAL",
        projectId,
        adminId,
      ],
    );
    registrations.push(firstRow(registration.rows).id);
  }
  let groupId = "";
  if (options.group === true) {
    const group = await sql.query<{ id: string }>(
      `INSERT INTO project_groups
         (institution_id, programme_id, academic_session_id, project_id,
          group_code, created_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [institutionId, programmeId, sessionId, projectId, `GRP-${tag}`, adminId],
    );
    groupId = firstRow(group.rows).id;
    await sql.query(
      `UPDATE student_project_registrations SET group_id = $1 WHERE project_id = $2`,
      [groupId, projectId],
    );
    for (const [index, userId] of [ownerId, memberId].entries()) {
      await sql.query(
        `INSERT INTO project_group_members
           (institution_id, group_id, project_id, student_registration_id,
            student_user_id, is_designated_submitter, member_status,
            designated_by_coordinator_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7)`,
        [
          institutionId,
          groupId,
          projectId,
          registrations[index],
          userId,
          index === 0,
          adminId,
        ],
      );
    }
  }

  const supervisorId = await seedUser(institutionId, "SUPER");
  const formerSupervisorId = await seedUser(institutionId, "FORMER");
  for (const [userId, status] of [
    [supervisorId, "ACTIVE"],
    [formerSupervisorId, "REASSIGNED_HISTORICAL"],
  ] as const) {
    const record = await sql.query<{ id: string }>(
      `INSERT INTO supervisor_records
         (institution_id, user_id, primary_department_id, academic_title)
       VALUES ($1, $2, $3, 'Dr.') RETURNING id`,
      [institutionId, userId, departmentId],
    );
    await sql.query(
      `INSERT INTO project_supervision_history
         (institution_id, programme_id, academic_session_id, project_id,
          supervisor_user_id, supervisor_record_id, assignment_status,
          assigned_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [institutionId, programmeId, sessionId, projectId, userId, firstRow(record.rows).id, status, adminId],
    );
  }
  const coordinatorId = await seedUser(institutionId, "COORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [institutionId, coordinatorId, programmeId, sessionId, adminId],
  );

  const deadline1 =
    options.milestone1Deadline ?? new Date(Date.now() + 7 * 86_400_000);
  const deadline2 = new Date(deadline1.getTime() + 30 * 86_400_000);
  const milestoneIds: string[] = [];
  for (const [index, spec] of [
    {
      title: "Chapter One",
      type: "INTERIM",
      deadline: deadline1,
      extensions: options.milestone1Extensions ?? ["pdf", "docx"],
      state:
        options.topicApproved === false
          ? "LOCKED"
          : "IN_PROGRESS_NOT_SUBMITTED",
    },
    {
      title: "Final Project",
      type: "FINAL_SUBMISSION",
      deadline: deadline2,
      extensions: ["pdf", "docx"],
      state: "LOCKED",
    },
  ].entries()) {
    const milestone = await sql.query<{ id: string }>(
      `INSERT INTO programme_milestones
         (institution_id, programme_id, academic_session_id, sequence_number,
          title, milestone_type, description_and_requirements,
          permitted_extensions, programme_deadline_utc, created_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,$6,'Requirements.',$7,$8,$9) RETURNING id`,
      [
        institutionId,
        programmeId,
        sessionId,
        index + 1,
        spec.title,
        spec.type,
        spec.extensions,
        spec.deadline,
        coordinatorId,
      ],
    );
    const milestoneId = firstRow(milestone.rows).id;
    milestoneIds.push(milestoneId);
    await sql.query(
      `INSERT INTO project_milestone_states
         (institution_id, project_id, milestone_id, sequence_number,
          progress_state, effective_deadline_utc, is_overdue)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        institutionId,
        projectId,
        milestoneId,
        index + 1,
        spec.state,
        spec.deadline,
        spec.deadline.getTime() < Date.now() &&
          spec.state === "IN_PROGRESS_NOT_SUBMITTED",
      ],
    );
  }

  return {
    institutionId,
    programmeId,
    sessionId,
    projectId,
    ownerId,
    memberId,
    supervisorId,
    formerSupervisorId,
    coordinatorId,
    appointmentId: firstRow(appointment.rows).id,
    milestone1Id: milestoneIds[0] as string,
    milestone2Id: milestoneIds[1] as string,
    groupId,
  };
}

function context(
  seed: Seed,
  activeRole: RoleCode,
  appointmentId: string | null = null,
): TenantContext {
  return {
    institutionId: seed.institutionId,
    isPlatformAdmin: false,
    activeRole,
    coordinatorAppointmentId: appointmentId,
  };
}

function actor(userId: string, activeRole: RoleCode): WorkspaceActor {
  return { userId, activeRole, ip: "127.0.0.1" };
}

function makeServices(): {
  submissions: SubmissionService;
  documents: DocumentService;
  latePenalties: LatePenaltyService;
} {
  const dependencies: WorkspaceDependencies = {
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    storage: new LocalFsStorageAdapter({
      root: storageRoot,
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    }),
    malwareScanner: new BypassMalwareScanner(),
  };
  const documentService = new DocumentService({ dependencies });
  const submissions = new SubmissionService({ dependencies, documentService });
  return {
    submissions,
    documents: documentService,
    latePenalties: new LatePenaltyService({ dependencies }),
  };
}

async function writeUpload(name = "chapter.pdf", bytes = PDF_BYTES) {
  const filePath = join(storageRoot, `upload-${uniq("tmp")}-${name}`);
  await writeFile(filePath, bytes);
  return filePath;
}

async function submit(
  seed: Seed,
  overrides: {
    userId?: string;
    milestoneId?: string;
    token?: string;
    body?: { submission_notes?: string; revision_summary?: string };
    originalName?: string;
    bytes?: Buffer<ArrayBuffer>;
  } = {},
) {
  return makeServices().submissions.submitSubmission({
    institutionId: seed.institutionId,
    tenantContext: context(seed, RoleCode.STUDENT),
    actor: actor(overrides.userId ?? seed.ownerId, RoleCode.STUDENT),
    appointmentId: null,
    projectId: seed.projectId,
    milestoneId: overrides.milestoneId ?? seed.milestone1Id,
    filePath: await writeUpload(overrides.originalName, overrides.bytes),
    originalName: overrides.originalName ?? "chapter.pdf",
    idempotencyToken: overrides.token ?? uniq("token-submit-"),
    body: {
      submission_notes: overrides.body?.submission_notes,
      revision_summary: overrides.body?.revision_summary,
    },
  });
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

async function stateOf(seed: Seed, sequence: number) {
  const row = await sql.query<{
    progress_state: string;
    approved_version_id: string | null;
    is_overdue: boolean;
  }>(
    `SELECT progress_state, approved_version_id, is_overdue
       FROM project_milestone_states WHERE project_id = $1 AND sequence_number = $2`,
    [seed.projectId, sequence],
  );
  return firstRow(row.rows);
}


beforeAll(async () => {
  storageRoot = await mkdtemp(join(os.tmpdir(), "clario-late-penalties-"));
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
  await rm(storageRoot, { recursive: true, force: true });
}, 60_000);


const JUSTIFICATION = "Verified hospital admission certificate provided";
const FLAT_POLICY = {
  penalties_enabled: true,
  grace_buffer_minutes: 0,
  calculation_mode: LatePenaltyCalculationMode.FLAT_MARKS_PER_DAY,
  penalty_rate_per_unit: "2.0000",
  max_penalty_cap: "10.0000",
};

function coordinatorCmd(
  seed: Seed,
  overrides: { userId?: string; role?: RoleCode; appointmentId?: string } = {},
) {
  const appointmentId = overrides.appointmentId ?? seed.appointmentId;
  const role = overrides.role ?? RoleCode.PROJECT_COORDINATOR;
  return {
    institutionId: seed.institutionId,
    tenantContext: context(seed, role, appointmentId),
    actor: actor(overrides.userId ?? seed.coordinatorId, role),
    appointmentId,
  };
}

async function putPolicy(
  seed: Seed,
  body: typeof FLAT_POLICY | Record<string, unknown> = FLAT_POLICY,
  overrides: { userId?: string; role?: RoleCode; appointmentId?: string } = {},
) {
  return makeServices().latePenalties.updatePolicy({
    ...coordinatorCmd(seed, overrides),
    body: body as typeof FLAT_POLICY,
  });
}

async function getPolicy(
  seed: Seed,
  overrides: { userId?: string; role?: RoleCode; appointmentId?: string } = {},
) {
  return makeServices().latePenalties.getPolicy(coordinatorCmd(seed, overrides));
}

async function override(
  seed: Seed,
  penaltyId: string,
  body: Record<string, unknown>,
  overrides: { userId?: string; role?: RoleCode; appointmentId?: string } = {},
) {
  return makeServices().latePenalties.overridePenalty({
    ...coordinatorCmd(seed, overrides),
    penaltyId,
    body: body as never,
  });
}

async function penaltyRows(seed: Seed) {
  const rows = await sql.query<{
    id: string;
    late_duration_minutes: number;
    calculated_penalty_marks: string;
    effective_penalty_marks: string;
    is_overridden: boolean;
  }>(
    `SELECT id, late_duration_minutes,
            calculated_penalty_marks::text AS calculated_penalty_marks,
            effective_penalty_marks::text AS effective_penalty_marks,
            is_overridden
       FROM project_late_penalties WHERE institution_id = $1
      ORDER BY created_at`,
    [seed.institutionId],
  );
  return rows.rows;
}

async function audits(seed: Seed, actionCode: string) {
  const rows = await sql.query<{
    previous_state_jsonb: Record<string, unknown> | null;
    resulting_state_jsonb: Record<string, unknown> | null;
    justification_reason: string | null;
    actor_user_id: string;
  }>(
    `SELECT previous_state_jsonb, resulting_state_jsonb,
            justification_reason, actor_user_id
       FROM audit_logs WHERE institution_id = $1 AND action_code = $2
      ORDER BY sequence_num`,
    [seed.institutionId, actionCode],
  );
  return rows.rows;
}

/** Second programme+session+coordinator in the same institution. */
async function seedOtherScope(seed: Seed) {
  const tag = uniq("OTHER");
  const programme = await sql.query<{ id: string; department_id: string; faculty_id: string }>(
    `SELECT department_id, faculty_id FROM programmes WHERE id = $1`,
    [seed.programmeId],
  );
  const { department_id, faculty_id } = firstRow(programme.rows);
  const otherProgramme = await sql.query<{ id: string }>(
    `INSERT INTO programmes (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE') RETURNING id`,
    [seed.institutionId, faculty_id, department_id, `Prog ${tag}`, tag.slice(0, 20)],
  );
  const otherSession = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', 'ACTIVE') RETURNING id`,
    [seed.institutionId, `2026/2027-${tag}`],
  );
  const otherCoordinatorId = await seedUser(seed.institutionId, "OCOORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [
      seed.institutionId,
      otherCoordinatorId,
      firstRow(otherProgramme.rows).id,
      firstRow(otherSession.rows).id,
      seed.coordinatorId,
    ],
  );
  return {
    coordinatorId: otherCoordinatorId,
    appointmentId: firstRow(appointment.rows).id,
  };
}

describe("late penalties (F-44)", () => {
  it("policy defaults advisory-zero; PUT/GET round-trip; no-op writes no audit", async () => {
    const seed = await seedProject("LP1");
    const initial = await getPolicy(seed);
    expect(initial.is_configured).toBe(false);
    expect(initial.penalties_enabled).toBe(false);
    expect(initial.calculation_mode).toBe("DISABLED_ADVISORY_ONLY");
    expect(initial.penalty_rate_per_unit).toBe("0.0000");
    expect(initial.max_penalty_cap).toBe("0.0000");
    expect(initial.updated_by_coordinator_id).toBeNull();

    const saved = await putPolicy(seed);
    expect(saved.is_configured).toBe(true);
    expect(saved.penalties_enabled).toBe(true);
    expect(saved.penalty_rate_per_unit).toBe("2.0000");
    expect(saved.updated_by_coordinator_id).toBe(seed.coordinatorId);
    expect(await getPolicy(seed)).toEqual(saved);

    const policyAudits = await audits(seed, "LATE_PENALTY_POLICY_UPDATED");
    expect(policyAudits).toHaveLength(1);
    expect(policyAudits[0]?.previous_state_jsonb).toMatchObject({
      is_configured: false,
      penalties_enabled: false,
    });
    expect(policyAudits[0]?.resulting_state_jsonb).toMatchObject({
      is_configured: true,
      penalties_enabled: true,
      penalty_rate_per_unit: "2.0000",
      max_penalty_cap: "10.0000",
    });

    // Identical PUT is a no-op: same wire, no second audit row.
    expect(await putPolicy(seed)).toEqual(saved);
    expect(await audits(seed, "LATE_PENALTY_POLICY_UPDATED")).toHaveLength(1);
  });

  it("IA/student denied; revoked appointment fails closed", async () => {
    const seed = await seedProject("LP2");
    await expectCode(
      getPolicy(seed, { role: RoleCode.INSTITUTIONAL_ADMIN }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      putPolicy(seed, FLAT_POLICY, { role: RoleCode.STUDENT, userId: seed.ownerId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await sql.query(
      `UPDATE coordinator_appointments SET status = 'ARCHIVED' WHERE id = $1`,
      [seed.appointmentId],
    );
    await expectCode(getPolicy(seed), "OUT_OF_ASSIGNMENT_SCOPE");
    await expectCode(putPolicy(seed), "OUT_OF_ASSIGNMENT_SCOPE");
  });

  it("AC-F44-01: late submission calculates 6 marks and serialises on the wire", async () => {
    const seed = await seedProject("LP3", {
      milestone1Deadline: new Date(Date.now() - 2.5 * 86_400_000),
    });
    await putPolicy(seed);
    const version = await submit(seed);
    expect(version.is_late).toBe(true);
    expect(version.late_penalty).not.toBeNull();
    expect(version.late_penalty?.calculated_penalty_marks).toBe("6.0000");
    expect(version.late_penalty?.effective_penalty_marks).toBe("6.0000");
    expect(version.late_penalty?.is_overridden).toBe(false);
    expect(version.late_penalty?.override_status).toBe("ACTIVE");

    const rows = await penaltyRows(seed);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.calculated_penalty_marks).toBe("6.0000");
    // Stored duration is deadline-exact, not grace-adjusted.
    expect(rows[0]?.late_duration_minutes).toBe(version.late_duration_minutes);
  });

  it("on-time submission creates no penalty row", async () => {
    const seed = await seedProject("LP4");
    await putPolicy(seed);
    const version = await submit(seed);
    expect(version.is_late).toBe(false);
    expect(version.late_penalty).toBeNull();
    expect(await penaltyRows(seed)).toHaveLength(0);
  });

  it("disabled/unconfigured scope records a zero penalty row", async () => {
    const seed = await seedProject("LP5", {
      milestone1Deadline: new Date(Date.now() - 3 * 86_400_000),
    });
    // No policy configured at all: advisory zero, row still recorded.
    const version = await submit(seed);
    expect(version.is_late).toBe(true);
    expect(version.late_penalty?.calculated_penalty_marks).toBe("0.0000");
    expect(version.late_penalty?.effective_penalty_marks).toBe("0.0000");
    expect(await penaltyRows(seed)).toHaveLength(1);
  });

  it("grace buffer absorbs lateness for penalty only", async () => {
    const seed = await seedProject("LP6", {
      milestone1Deadline: new Date(Date.now() - 90 * 60_000),
    });
    await putPolicy(seed, { ...FLAT_POLICY, grace_buffer_minutes: 120 });
    const version = await submit(seed);
    expect(version.is_late).toBe(true);
    expect(version.late_penalty?.calculated_penalty_marks).toBe("0.0000");
  });

  it("rule changes are non-retroactive to existing penalties (decision 17)", async () => {
    const seed = await seedProject("LP7", {
      milestone1Deadline: new Date(Date.now() - 2.5 * 86_400_000),
    });
    await putPolicy(seed);
    await submit(seed);
    await putPolicy(seed, { ...FLAT_POLICY, penalty_rate_per_unit: "5.0000" });
    const rows = await penaltyRows(seed);
    expect(rows[0]?.calculated_penalty_marks).toBe("6.0000");
    expect(rows[0]?.effective_penalty_marks).toBe("6.0000");
    expect((await getPolicy(seed)).penalty_rate_per_unit).toBe("5.0000");
  });

  it("AC-F44-02: waive audits previous/new/justification and notifies all students", async () => {
    const seed = await seedProject("LP8", {
      group: true,
      milestone1Deadline: new Date(Date.now() - 2.5 * 86_400_000),
    });
    await putPolicy(seed);
    const version = await submit(seed);
    const penaltyId = version.late_penalty?.id as string;

    const waived = await override(seed, penaltyId, {
      override_action: "WAIVE_COMPLETELY",
      justification: JUSTIFICATION,
    });
    expect(waived.effective_penalty_marks).toBe("0.0000");
    expect(waived.overridden_penalty_marks).toBe("0.0000");
    expect(waived.calculated_penalty_marks).toBe("6.0000");
    expect(waived.is_overridden).toBe(true);
    expect(waived.override_status).toBe("WAIVED");
    expect(waived.override_reason).toBe(JUSTIFICATION);
    expect(waived.overridden_by_coordinator_id).toBe(seed.coordinatorId);

    const overrideAudits = await audits(seed, "LATE_PENALTY_OVERRIDDEN");
    expect(overrideAudits).toHaveLength(1);
    expect(overrideAudits[0]?.previous_state_jsonb).toMatchObject({
      effective_penalty_marks: "6.0000",
      is_overridden: false,
    });
    expect(overrideAudits[0]?.resulting_state_jsonb).toMatchObject({
      effective_penalty_marks: "0.0000",
      override_action: "WAIVE_COMPLETELY",
    });
    expect(overrideAudits[0]?.justification_reason).toBe(JUSTIFICATION);
    expect(overrideAudits[0]?.actor_user_id).toBe(seed.coordinatorId);

    // Both group students notified; justification never emailed.
    const events = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE institution_id = $1
          AND event_type = 'LATE_PENALTY_OVERRIDE_NOTIFICATION'`,
      [seed.institutionId],
    );
    expect(events.rows).toHaveLength(2);
    expect(JSON.stringify(events.rows)).not.toContain(JUSTIFICATION);
    expect(events.rows[0]?.payload_jsonb.deep_link_path).toBe(
      `/projects/${seed.projectId}/workspace`,
    );

    // Version history now shows the waived penalty (FR-152).
    const history = await makeServices().submissions.listSubmissionVersions({
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.STUDENT),
      actor: actor(seed.ownerId, RoleCode.STUDENT),
      appointmentId: null,
      projectId: seed.projectId,
      milestoneId: seed.milestone1Id,
      query: { limit: 50 },
    });
    expect(history.items[0]?.late_penalty?.override_status).toBe("WAIVED");
    expect(history.items[0]?.late_penalty?.effective_penalty_marks).toBe("0.0000");
  });

  it("adjust bounds, re-override, cross-scope 404, published lock", async () => {
    const seed = await seedProject("LP9", {
      milestone1Deadline: new Date(Date.now() - 2.5 * 86_400_000),
    });
    await putPolicy(seed);
    const version = await submit(seed);
    const penaltyId = version.late_penalty?.id as string;

    // Adjust above the calculated penalty is rejected (FR-150).
    await expectCode(
      override(seed, penaltyId, {
        override_action: "ADJUST_VALUE",
        overridden_penalty_marks: "6.0001",
        justification: JUSTIFICATION,
      }),
      "VALIDATION_ERROR",
    );

    const adjusted = await override(seed, penaltyId, {
      override_action: "ADJUST_VALUE",
      overridden_penalty_marks: "3.5000",
      justification: JUSTIFICATION,
    });
    expect(adjusted.effective_penalty_marks).toBe("3.5000");
    expect(adjusted.override_status).toBe("OVERRIDDEN");

    // Re-override allowed with fresh justification; audit chains.
    const waived = await override(seed, penaltyId, {
      override_action: "WAIVE_COMPLETELY",
      justification: "Further evidence accepted on review.",
    });
    expect(waived.effective_penalty_marks).toBe("0.0000");
    const overrideAudits = await audits(seed, "LATE_PENALTY_OVERRIDDEN");
    expect(overrideAudits).toHaveLength(2);
    expect(overrideAudits[1]?.previous_state_jsonb).toMatchObject({
      effective_penalty_marks: "3.5000",
    });

    // Cross-scope coordinator: indistinguishable 404.
    const other = await seedOtherScope(seed);
    await expectCode(
      override(
        seed,
        penaltyId,
        { override_action: "WAIVE_COMPLETELY", justification: JUSTIFICATION },
        { userId: other.coordinatorId, appointmentId: other.appointmentId },
      ),
      "RESOURCE_NOT_FOUND",
    );
    // Unknown penalty id: same 404.
    await expectCode(
      override(seed, "0192f2c0-0000-7000-8000-000000000099", {
        override_action: "WAIVE_COMPLETELY",
        justification: JUSTIFICATION,
      }),
      "RESOURCE_NOT_FOUND",
    );

    // Published results lock overrides (BR-21).
    await sql.query(
      `UPDATE projects SET published_at = NOW(), lifecycle_status = 'RESULTS_PUBLISHED'
        WHERE id = $1`,
      [seed.projectId],
    );
    await expectCode(
      override(seed, penaltyId, {
        override_action: "ADJUST_VALUE",
        overridden_penalty_marks: "1.0000",
        justification: JUSTIFICATION,
      }),
      "BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION",
    );
  });

  it("closed session: policy/override writes 409, reads stay open; archived programme 409", async () => {
    const seed = await seedProject("LP10", {
      milestone1Deadline: new Date(Date.now() - 2.5 * 86_400_000),
    });
    await putPolicy(seed);
    const version = await submit(seed);
    const penaltyId = version.late_penalty?.id as string;

    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED' WHERE id = $1`,
      [seed.sessionId],
    );
    expect((await getPolicy(seed)).is_configured).toBe(true);
    await expectCode(
      putPolicy(seed, { ...FLAT_POLICY, penalty_rate_per_unit: "3.0000" }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
    );
    await expectCode(
      override(seed, penaltyId, {
        override_action: "WAIVE_COMPLETELY",
        justification: JUSTIFICATION,
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
    );

    const archived = await seedProject("LP11");
    await sql.query(`UPDATE programmes SET status = 'ARCHIVED' WHERE id = $1`, [
      archived.programmeId,
    ]);
    await expectCode(putPolicy(archived), "PROGRAMME_ARCHIVED");
    expect((await getPolicy(archived)).is_configured).toBe(false);
  });
});
