import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { DiscussionEntryType, RoleCode } from "@clario/shared-contracts";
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
import { ReviewService } from "../../../modules/workspace/review.service.js";
import { SubmissionService } from "../../../modules/workspace/submission.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 5 Step 4 review/feedback/discussions (F-33/F-34): approval
 * unlocks next milestone (AC-F33-01), revisions re-open resubmission
 * (AC-F33-02), mandatory feedback (AC-F33-03), version-bound thread
 * (AC-F34-01/02), former-supervisor/coordinator/IA denial, superseded
 * version conflict, annotated attachment, final examination document.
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

function makeServices(): { submissions: SubmissionService; review: ReviewService } {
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
  return {
    submissions: new SubmissionService({ dependencies, documentService }),
    review: new ReviewService({ dependencies, documentService }),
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

async function review(
  seed: Seed,
  versionId: string,
  body: { decision: "APPROVED" | "REVISIONS_REQUESTED" | "REJECTED"; feedback?: string },
  overrides: { userId?: string; role?: RoleCode; appointmentId?: string | null; attachment?: boolean } = {},
) {
  const role = overrides.role ?? RoleCode.PROJECT_SUPERVISOR;
  return makeServices().review.reviewSubmission({
    institutionId: seed.institutionId,
    tenantContext: context(seed, role, overrides.appointmentId ?? null),
    actor: actor(overrides.userId ?? seed.supervisorId, role),
    appointmentId: overrides.appointmentId ?? null,
    projectId: seed.projectId,
    versionId,
    body: { decision: body.decision, feedback: body.feedback },
    ...(overrides.attachment === true
      ? {
          attachment: {
            filePath: await writeUpload("annotated.pdf"),
            originalName: "annotated.pdf",
            idempotencyToken: uniq("token-attach-"),
          },
        }
      : {}),
  });
}

async function postDiscussion(
  seed: Seed,
  versionId: string,
  userId: string,
  role: RoleCode,
  body: { comment_body: string; entry_type?: "DISCUSSION_COMMENT" | "FORMAL_REVIEW_FEEDBACK" },
  appointmentId: string | null = null,
) {
  return makeServices().review.postDiscussion({
    institutionId: seed.institutionId,
    tenantContext: context(seed, role, appointmentId),
    actor: actor(userId, role),
    appointmentId,
    projectId: seed.projectId,
    versionId,
    body: {
      comment_body: body.comment_body,
      entry_type: (body.entry_type ?? "DISCUSSION_COMMENT") as DiscussionEntryType,
    },
  });
}

async function listDiscussions(
  seed: Seed,
  versionId: string,
  userId: string,
  role: RoleCode,
  appointmentId: string | null = null,
) {
  return makeServices().review.listDiscussions({
    institutionId: seed.institutionId,
    tenantContext: context(seed, role, appointmentId),
    actor: actor(userId, role),
    appointmentId,
    projectId: seed.projectId,
    versionId,
    query: { limit: 50 },
  });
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

describe("supervisor review (F-33)", () => {
  it("approval unlocks next milestone, audits, notifies students (AC-F33-01)", async () => {
    const seed = await seedProject("APPROVE", { group: true });
    const version = await submit(seed);
    const result = await review(seed, version.id, {
      decision: "APPROVED",
      feedback: "Strong chapter, well done.",
    });
    expect(result.progress_state).toBe("APPROVED");
    expect(result.next_milestone?.sequence_number).toBe(2);
    expect(result.next_milestone?.progress_state).toBe(
      "IN_PROGRESS_NOT_SUBMITTED",
    );
    expect(result.is_examination_document).toBe(false);
    expect(result.feedback_entry_id).not.toBeNull();
    expect((await stateOf(seed, 1)).approved_version_id).toBe(version.id);
    expect((await stateOf(seed, 2)).progress_state).toBe(
      "IN_PROGRESS_NOT_SUBMITTED",
    );

    const outbox = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE event_type = 'SUBMISSION_REVIEW_DECISION_NOTIFICATION' AND aggregate_id = $1`,
      [version.id],
    );
    expect(outbox.rows).toHaveLength(2); // both group members
    expect(JSON.stringify(outbox.rows)).not.toContain("Strong chapter");
    const audit = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs
        WHERE action_code = 'SUBMISSION_REVIEWED' AND target_entity_id = $1`,
      [version.id],
    );
    expect(firstRow(audit.rows).n).toBe("1");

    // Already decided: conflict, not a silent no-op.
    await expectCode(
      review(seed, version.id, { decision: "APPROVED" }),
      "SUBMISSION_REVIEW_STATE_CONFLICT",
    );
    // Approved milestone accepts no further version (FR-106).
    await expectCode(submit(seed), "MILESTONE_ALREADY_APPROVED");
  });

  it("revisions requested re-opens resubmission; superseded version unreviewable (AC-F33-02)", async () => {
    const seed = await seedProject("REVISE");
    const v1 = await submit(seed);
    const result = await review(seed, v1.id, {
      decision: "REVISIONS_REQUESTED",
      feedback: "Please expand the methodology and cite sources.",
    });
    expect(result.progress_state).toBe("REVISIONS_REQUESTED");
    expect((await stateOf(seed, 2)).progress_state).toBe("LOCKED");

    const v2 = await submit(seed, {
      body: { revision_summary: "Expanded methodology with citations." },
    });
    expect(v2.version_number).toBe(2);
    expect(v2.parent_version_id).toBe(v1.id);
    await expectCode(
      review(seed, v1.id, { decision: "APPROVED" }),
      "SUBMISSION_REVIEW_STATE_CONFLICT",
    );
    const approved = await review(seed, v2.id, { decision: "APPROVED" });
    expect(approved.feedback_entry_id).toBeNull();
    expect(approved.next_milestone?.progress_state).toBe(
      "IN_PROGRESS_NOT_SUBMITTED",
    );
  });

  it("denies former supervisor, coordinator, student and IA review", async () => {
    const seed = await seedProject("DENY");
    const version = await submit(seed);
    await expectCode(
      review(seed, version.id, { decision: "APPROVED" }, { userId: seed.formerSupervisorId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      review(
        seed,
        version.id,
        { decision: "APPROVED" },
        {
          userId: seed.coordinatorId,
          role: RoleCode.PROJECT_COORDINATOR,
          appointmentId: seed.appointmentId,
        },
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      review(seed, version.id, { decision: "APPROVED" }, { userId: seed.ownerId, role: RoleCode.STUDENT }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      review(seed, version.id, { decision: "APPROVED" }, { userId: seed.coordinatorId, role: RoleCode.INSTITUTIONAL_ADMIN }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Cross-project version id is an indistinguishable 404.
    const other = await seedProject("DENY2");
    await expectCode(
      review(other, version.id, { decision: "APPROVED" }),
      "RESOURCE_NOT_FOUND",
    );
  });

  it("annotated attachment rides the pipeline and downloads for students", async () => {
    const seed = await seedProject("ATTACH");
    const version = await submit(seed);
    const result = await review(
      seed,
      version.id,
      {
        decision: "REJECTED",
        feedback: "This does not meet the brief; see annotations.",
      },
      { attachment: true },
    );
    expect(result.annotated_attachment_object_id).not.toBeNull();
    const stored = await sql.query<{ document_category: string; malware_scan_status: string }>(
      `SELECT document_category, malware_scan_status FROM storage_objects WHERE id = $1`,
      [result.annotated_attachment_object_id],
    );
    expect(firstRow(stored.rows).document_category).toBe(
      "SUPERVISOR_FEEDBACK_ATTACHMENT",
    );
    expect(firstRow(stored.rows).malware_scan_status).toBe("CLEAN");
    const thread = await listDiscussions(seed, version.id, seed.ownerId, RoleCode.STUDENT);
    expect(thread.items).toHaveLength(1);
    expect(thread.items[0]?.entry_type).toBe("FORMAL_REVIEW_FEEDBACK");
    expect(thread.items[0]?.annotated_attachment?.download_path).toContain(
      "/download",
    );
    expect((await stateOf(seed, 1)).progress_state).toBe("REJECTED");
  });

  it("final approval marks the examination document, lifecycle stays FINAL_SUBMITTED", async () => {
    const seed = await seedProject("FINAL");
    const v1 = await submit(seed);
    await review(seed, v1.id, { decision: "APPROVED" });
    const final = await submit(seed, { milestoneId: seed.milestone2Id });
    const lifecycle = await sql.query<{ lifecycle_status: string }>(
      `SELECT lifecycle_status FROM projects WHERE id = $1`,
      [seed.projectId],
    );
    expect(firstRow(lifecycle.rows).lifecycle_status).toBe("FINAL_SUBMITTED");
    const result = await review(seed, final.id, { decision: "APPROVED" });
    expect(result.is_examination_document).toBe(true);
    expect(result.lifecycle_status).toBe("FINAL_SUBMITTED");
    expect(result.next_milestone).toBeNull();
  });

  it("closed session blocks review and discussion posts, reads stay open", async () => {
    const seed = await seedProject("CLOSED");
    const version = await submit(seed);
    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED' WHERE id = $1`,
      [seed.sessionId],
    );
    await expectCode(
      review(seed, version.id, { decision: "APPROVED" }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
    );
    await expectCode(
      postDiscussion(seed, version.id, seed.ownerId, RoleCode.STUDENT, {
        comment_body: "Any update?",
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
    );
    const thread = await listDiscussions(seed, version.id, seed.ownerId, RoleCode.STUDENT);
    expect(thread.items).toHaveLength(0);
  });
});

describe("version-bound discussions (F-34)", () => {
  it("feedback + member reply share one chronological thread (AC-F34-01)", async () => {
    const seed = await seedProject("THREAD", { group: true });
    const version = await submit(seed);
    await review(seed, version.id, {
      decision: "REVISIONS_REQUESTED",
      feedback: "Please clarify the sampling approach used here.",
    });
    // Non-designated member may discuss (FR-112, BR-08 does not apply).
    const reply = await postDiscussion(
      seed,
      version.id,
      seed.memberId,
      RoleCode.STUDENT,
      { comment_body: "We used stratified sampling; shall we expand?" },
    );
    expect(reply.entry_type).toBe("DISCUSSION_COMMENT");
    const thread = await listDiscussions(seed, version.id, seed.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    expect(thread.items.map((item) => item.entry_type)).toEqual([
      "FORMAL_REVIEW_FEEDBACK",
      "DISCUSSION_COMMENT",
    ]);
    expect(thread.items[1]?.author_user_id).toBe(seed.memberId);
    // Counterpart notified, text never in payload (FR-115/FR-248).
    const outbox = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE event_type = 'DISCUSSION_ENTRY_NOTIFICATION'`,
    );
    expect(outbox.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(outbox.rows)).not.toContain("stratified");
    const audit = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs
        WHERE action_code = 'DISCUSSION_ENTRY_POSTED' AND target_entity_id = $1`,
      [reply.id],
    );
    expect(firstRow(audit.rows).n).toBe("1");
  });

  it("coordinator and former supervisor cannot read or post (FR-114)", async () => {
    const seed = await seedProject("COORDDENY");
    const version = await submit(seed);
    await expectCode(
      listDiscussions(seed, version.id, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, seed.appointmentId),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      postDiscussion(seed, version.id, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, { comment_body: "Monitoring." }, seed.appointmentId),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      listDiscussions(seed, version.id, seed.formerSupervisorId, RoleCode.PROJECT_SUPERVISOR),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      postDiscussion(seed, version.id, seed.ownerId, RoleCode.STUDENT, {
        comment_body: "Formal feedback from a student.",
        entry_type: "FORMAL_REVIEW_FEEDBACK",
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
  });

  it("supervisor may post standalone formal feedback on any version (FR-111)", async () => {
    const seed = await seedProject("STANDALONE");
    const version = await submit(seed);
    const entry = await postDiscussion(
      seed,
      version.id,
      seed.supervisorId,
      RoleCode.PROJECT_SUPERVISOR,
      {
        comment_body: "Interim note: check your references format.",
        entry_type: "FORMAL_REVIEW_FEEDBACK",
      },
    );
    expect(entry.entry_type).toBe("FORMAL_REVIEW_FEEDBACK");
    // Review still possible afterwards.
    const result = await review(seed, version.id, { decision: "APPROVED" });
    expect(result.progress_state).toBe("APPROVED");
  });
});
