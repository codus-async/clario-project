import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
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
import { LocalFsStorageAdapter } from "../../../infrastructure/storage/local-fs-storage.js";
import { BypassMalwareScanner } from "../../../infrastructure/storage/malware-scanner.js";
import {
  DocumentService,
  type WorkspaceDependencies,
} from "../../../modules/workspace/document.service.js";
import { SubmissionService } from "../../../modules/workspace/submission.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 5 Step 3 formal submissions (F-32/F-35/F-43): on-time + late
 * recording from server receipt, BR-08 submitter authority, BR-10
 * gating, already-awaiting/approved blocks, idempotent retry without
 * duplicate versions, concurrent double-submit exactly-one, revision
 * resubmission with parent linkage, chronological history with
 * coordinator metadata-only redaction, former-supervisor/IA denial,
 * closed-session denial, disguised-file and per-milestone extension
 * rejection, final submission lifecycle transition.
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
  if (options.group === true) {
    const group = await sql.query<{ id: string }>(
      `INSERT INTO project_groups
         (institution_id, programme_id, academic_session_id, project_id,
          group_code, created_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [institutionId, programmeId, sessionId, projectId, `GRP-${tag}`, adminId],
    );
    const groupId = firstRow(group.rows).id;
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

function makeService(): SubmissionService {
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
  return new SubmissionService({
    dependencies,
    documentService: new DocumentService({ dependencies }),
  });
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
  return makeService().submitSubmission({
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

beforeAll(async () => {
  storageRoot = await mkdtemp(join(os.tmpdir(), "clario-submissions-"));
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

describe("formal submissions (F-32/F-43)", () => {
  it("records v1 on time, moves state, audits, notifies supervisor; retry is idempotent", async () => {
    const seed = await seedProject("ONTIME");
    const token = uniq("token-ontime-");
    const version = await submit(seed, {
      token,
      body: { submission_notes: "Please review." },
    });
    expect(version.version_number).toBe(1);
    expect(version.parent_version_id).toBeNull();
    expect(version.is_late).toBe(false);
    expect(version.progress_state).toBe("SUBMITTED_AWAITING_REVIEW");
    expect(version.download_path).toContain("/download");
    expect(version.idempotent_replay).toBe(false);

    const state = await sql.query<{
      progress_state: string;
      latest_version_number: number;
    }>(
      `SELECT progress_state, latest_version_number FROM project_milestone_states
        WHERE project_id = $1 AND milestone_id = $2`,
      [seed.projectId, seed.milestone1Id],
    );
    expect(firstRow(state.rows).progress_state).toBe(
      "SUBMITTED_AWAITING_REVIEW",
    );
    expect(firstRow(state.rows).latest_version_number).toBe(1);

    const stored = await sql.query<{
      is_immutable_formal_version: boolean;
      document_category: string;
    }>(
      `SELECT is_immutable_formal_version, document_category FROM storage_objects WHERE id = $1`,
      [version.storage_object_id],
    );
    expect(firstRow(stored.rows).is_immutable_formal_version).toBe(true);
    expect(firstRow(stored.rows).document_category).toBe(
      "MILESTONE_SUBMISSION",
    );

    const outbox = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE event_type = 'SUBMISSION_RECEIVED_NOTIFICATION' AND aggregate_id = $1`,
      [version.id],
    );
    expect(outbox.rows).toHaveLength(1);
    expect(JSON.stringify(firstRow(outbox.rows).payload_jsonb)).not.toContain(
      "Please review",
    );
    const audit = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs
        WHERE action_code = 'SUBMISSION_VERSION_CREATED' AND target_entity_id = $1`,
      [version.id],
    );
    expect(firstRow(audit.rows).n).toBe("1");

    // Idempotent retry: same token + same bytes returns the original.
    const retry = await submit(seed, { token });
    expect(retry.id).toBe(version.id);
    expect(retry.idempotent_replay).toBe(true);
    const count = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM submission_versions WHERE project_id = $1`,
      [seed.projectId],
    );
    expect(firstRow(count.rows).n).toBe("1");

    // Same token, different bytes: conflict, never an alias.
    await expectCode(
      submit(seed, {
        token,
        bytes: Buffer.from("%PDF-1.7\ndifferent\n"),
      }),
      "VALIDATION_ERROR",
    );
    // New token while awaiting review: blocked (FR-106).
    await expectCode(submit(seed), "SUBMISSION_ALREADY_AWAITING_REVIEW");
  });

  it("records lateness from server receipt and clears overdue (AC-F43-01)", async () => {
    const seed = await seedProject("LATE", {
      milestone1Deadline: new Date(Date.now() - 135 * 60_000),
    });
    const version = await submit(seed);
    expect(version.is_late).toBe(true);
    expect(version.late_duration_minutes).toBeGreaterThanOrEqual(135);
    expect(version.late_duration_minutes).toBeLessThanOrEqual(137);
    expect(version.late_duration_days_ceil).toBe(1);
    const state = await sql.query<{ is_overdue: boolean }>(
      `SELECT is_overdue FROM project_milestone_states WHERE project_id = $1 AND sequence_number = 1`,
      [seed.projectId],
    );
    expect(firstRow(state.rows).is_overdue).toBe(false);
  });

  it("concurrent submissions yield exactly one version", async () => {
    const seed = await seedProject("RACE");
    const results = await Promise.allSettled([submit(seed), submit(seed)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const count = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM submission_versions WHERE project_id = $1`,
      [seed.projectId],
    );
    expect(firstRow(count.rows).n).toBe("1");
  });

  it("BR-08: non-designated group member is denied, submitter succeeds", async () => {
    const seed = await seedProject("GROUP", { group: true });
    await expectCode(
      submit(seed, { userId: seed.memberId }),
      "BR_08_DESIGNATED_SUBMITTER_ONLY",
    );
    const version = await submit(seed);
    expect(version.version_number).toBe(1);
  });

  it("gates: locked milestone, unapproved topic, closed session, disguised and non-permitted files", async () => {
    const seed = await seedProject("GATES");
    await expectCode(
      submit(seed, { milestoneId: seed.milestone2Id }),
      "BR_10_PRECEDING_MILESTONE_NOT_APPROVED",
    );
    await expectCode(
      submit(seed, {
        originalName: "chapter1.pdf",
        bytes: Buffer.from("MZ\x90\x00 executable"),
      }),
      "FILE_MAGIC_BYTE_MISMATCH",
    );
    const pdfOnly = await seedProject("PDFONLY", {
      milestone1Extensions: ["pdf"],
    });
    await expectCode(
      submit(pdfOnly, { originalName: "chapter.docx" }),
      "UNSUPPORTED_FILE_EXTENSION",
    );
    const noTopic = await seedProject("NOTOPIC", { topicApproved: false });
    await expectCode(
      submit(noTopic),
      "BR_10_PRECEDING_MILESTONE_NOT_APPROVED",
    );
    const closed = await seedProject("CLOSED", { sessionStatus: "CLOSED" });
    await expectCode(submit(closed), "CLOSED_ACADEMIC_SESSION_READ_ONLY");
    const count = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM submission_versions
        WHERE project_id = ANY($1::uuid[])`,
      [[seed.projectId, pdfOnly.projectId, noTopic.projectId, closed.projectId]],
    );
    expect(firstRow(count.rows).n).toBe("0");
  });
});

describe("versions and history (F-35)", () => {
  it("resubmission requires a summary, chains parent, history is chronological and redacted for coordinator", async () => {
    const seed = await seedProject("REVISE");
    const v1 = await submit(seed, {
      body: { submission_notes: "First attempt." },
    });
    await sql.query(
      `UPDATE submission_versions SET review_decision = 'REVISIONS_REQUESTED' WHERE id = $1`,
      [v1.id],
    );
    await sql.query(
      `UPDATE project_milestone_states SET progress_state = 'REVISIONS_REQUESTED'
        WHERE project_id = $1 AND sequence_number = 1`,
      [seed.projectId],
    );
    await expectCode(submit(seed), "VALIDATION_ERROR");
    const v2 = await submit(seed, {
      body: { revision_summary: "Rewrote the methodology section." },
      bytes: Buffer.from("%PDF-1.7\n%chapter-one-v2\n"),
    });
    expect(v2.version_number).toBe(2);
    expect(v2.parent_version_id).toBe(v1.id);

    const service = makeService();
    const history = await service.listSubmissionVersions({
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.PROJECT_SUPERVISOR),
      actor: actor(seed.supervisorId, RoleCode.PROJECT_SUPERVISOR),
      appointmentId: null,
      projectId: seed.projectId,
      milestoneId: seed.milestone1Id,
      query: { limit: 50 },
    });
    expect(history.items.map((item) => item.version_number)).toEqual([1, 2]);
    expect(history.items[0]?.review_decision).toBe("REVISIONS_REQUESTED");
    expect(history.items[1]?.revision_summary).toContain("methodology");
    expect(history.metadata_only).toBe(false);

    const coordinatorHistory = await service.listSubmissionVersions({
      institutionId: seed.institutionId,
      tenantContext: context(
        seed,
        RoleCode.PROJECT_COORDINATOR,
        seed.appointmentId,
      ),
      actor: actor(seed.coordinatorId, RoleCode.PROJECT_COORDINATOR),
      appointmentId: seed.appointmentId,
      projectId: seed.projectId,
      milestoneId: seed.milestone1Id,
      query: { limit: 50 },
    });
    expect(coordinatorHistory.metadata_only).toBe(true);
    expect(coordinatorHistory.items[0]?.sanitized_file_name).toBeNull();
    expect(coordinatorHistory.items[0]?.submission_notes).toBeNull();
    expect(coordinatorHistory.items[0]?.download_path).toBeNull();
    expect(coordinatorHistory.items[0]?.is_late).toBe(false);

    // Former supervisor and IA have no relationship: denied.
    await expectCode(
      service.listSubmissionVersions({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.PROJECT_SUPERVISOR),
        actor: actor(seed.formerSupervisorId, RoleCode.PROJECT_SUPERVISOR),
        appointmentId: null,
        projectId: seed.projectId,
        milestoneId: seed.milestone1Id,
        query: { limit: 50 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      service.listSubmissionVersions({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.INSTITUTIONAL_ADMIN),
        actor: actor(seed.coordinatorId, RoleCode.INSTITUTIONAL_ADMIN),
        appointmentId: null,
        projectId: seed.projectId,
        milestoneId: seed.milestone1Id,
        query: { limit: 50 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
  });

  it("final submission after approval moves lifecycle to FINAL_SUBMITTED", async () => {
    const seed = await seedProject("FINAL");
    await submit(seed);
    await sql.query(
      `UPDATE project_milestone_states SET progress_state = 'APPROVED'
        WHERE project_id = $1 AND sequence_number = 1`,
      [seed.projectId],
    );
    await sql.query(
      `UPDATE project_milestone_states SET progress_state = 'IN_PROGRESS_NOT_SUBMITTED'
        WHERE project_id = $1 AND sequence_number = 2`,
      [seed.projectId],
    );
    // Approved milestone accepts no further version (FR-106).
    await expectCode(submit(seed), "MILESTONE_ALREADY_APPROVED");
    const final = await submit(seed, { milestoneId: seed.milestone2Id });
    expect(final.milestone_type).toBe("FINAL_SUBMISSION");
    const project = await sql.query<{ lifecycle_status: string }>(
      `SELECT lifecycle_status FROM projects WHERE id = $1`,
      [seed.projectId],
    );
    expect(firstRow(project.rows).lifecycle_status).toBe("FINAL_SUBMITTED");
    const stored = await sql.query<{ document_category: string }>(
      `SELECT document_category FROM storage_objects WHERE id = $1`,
      [final.storage_object_id],
    );
    expect(firstRow(stored.rows).document_category).toBe(
      "FINAL_PROJECT_SUBMISSION",
    );
  });
});
