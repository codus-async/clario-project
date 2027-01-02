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
import { ExtensionService } from "../../../modules/workspace/extension.service.js";
import { SubmissionService } from "../../../modules/workspace/submission.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 5 Step 6 deadline extensions (F-42): any-member request
 * (decision 14), supervisor recommendation, coordinator decision
 * (BR-15, AC-F42-01…03), evidence access, one-open rule
 * (decision 15), overdue clearing, closed-session denial.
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
  extensions: ExtensionService;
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
    extensions: new ExtensionService({ dependencies, documentService }),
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


function cmd(
  seed: Seed,
  userId: string,
  role: RoleCode,
  appointmentId: string | null = null,
) {
  return {
    institutionId: seed.institutionId,
    tenantContext: context(seed, role, appointmentId),
    actor: actor(userId, role),
    appointmentId,
    projectId: seed.projectId,
  };
}

const REASON = "Medical evidence attached for the delay.";
const COMMENTS = "The justification is well supported here.";

async function requestExtension(
  seed: Seed,
  overrides: {
    userId?: string;
    role?: RoleCode;
    milestoneId?: string;
    deadline?: Date;
    evidence?: boolean;
    token?: string;
  } = {},
) {
  const deadline =
    overrides.deadline ?? new Date(Date.now() + 14 * 86_400_000);
  return makeServices().extensions.createExtension({
    ...cmd(
      seed,
      overrides.userId ?? seed.ownerId,
      overrides.role ?? RoleCode.STUDENT,
    ),
    body: {
      milestone_id: overrides.milestoneId ?? seed.milestone1Id,
      requested_new_deadline_utc: deadline.toISOString(),
      student_reason: REASON,
    },
    ...(overrides.evidence === true
      ? {
          evidence: {
            filePath: await writeUpload("evidence.pdf"),
            originalName: "evidence.pdf",
            idempotencyToken: overrides.token ?? uniq("token-evidence-"),
          },
        }
      : {}),
  });
}

async function recommend(
  seed: Seed,
  extensionId: string,
  overrides: {
    userId?: string;
    recommendation?: "RECOMMEND" | "DECLINE";
    adjusted?: Date;
  } = {},
) {
  return makeServices().extensions.supervisorRecommendation({
    ...cmd(seed, overrides.userId ?? seed.supervisorId, RoleCode.PROJECT_SUPERVISOR),
    extensionId,
    body: {
      recommendation: overrides.recommendation ?? "RECOMMEND",
      ...(overrides.adjusted !== undefined
        ? { recommended_deadline_utc: overrides.adjusted.toISOString() }
        : {}),
      supervisor_comments: COMMENTS,
    },
  });
}

async function decide(
  seed: Seed,
  extensionId: string,
  overrides: {
    decision?: "APPROVE" | "REJECT";
    approved?: Date;
    appointmentId?: string;
  } = {},
) {
  return makeServices().extensions.coordinatorDecision({
    institutionId: seed.institutionId,
    tenantContext: context(
      seed,
      RoleCode.PROJECT_COORDINATOR,
      overrides.appointmentId ?? seed.appointmentId,
    ),
    actor: actor(seed.coordinatorId, RoleCode.PROJECT_COORDINATOR),
    appointmentId: overrides.appointmentId ?? seed.appointmentId,
    extensionId,
    body: {
      decision: overrides.decision ?? "APPROVE",
      ...(overrides.approved !== undefined
        ? { approved_extended_deadline_utc: overrides.approved.toISOString() }
        : {}),
      coordinator_comments: COMMENTS,
    },
  });
}

async function outboxEvents(seed: Seed, eventType: string) {
  const rows = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
    `SELECT payload_jsonb FROM transactional_outbox_events
      WHERE institution_id = $1 AND event_type = $2`,
    [seed.institutionId, eventType],
  );
  return rows.rows;
}

describe("deadline extensions (F-42)", () => {
  it("AC-F42-01: member request → recommend → approve moves deadline, submission on time", async () => {
    const seed = await seedProject("EXT1", { group: true });
    // Non-designated member may request (decision 14).
    const requestedDeadline = new Date(Date.now() + 14 * 86_400_000);
    const created = await requestExtension(seed, {
      userId: seed.memberId,
      deadline: requestedDeadline,
      evidence: true,
    });
    expect(created.status).toBe("PENDING_SUPERVISOR_RECOMMENDATION");
    expect(created.student_reason).toBe(REASON);
    expect(created.evidence_download_path).toContain("/download");
    expect(created.supervisor_user_id).toBe(seed.supervisorId);

    // Coordinator cannot approve before recommendation (AC-F42-02).
    await expectCode(
      decide(seed, created.id),
      "EXTENSION_REQUEST_STATE_CONFLICT",
    );

    const recommended = await recommend(seed, created.id);
    expect(recommended.status).toBe("RECOMMENDED_PENDING_COORDINATOR");
    expect(recommended.supervisor_recommended_deadline_utc).toBe(
      requestedDeadline.toISOString(),
    );

    const approved = await decide(seed, created.id);
    expect(approved.status).toBe("APPROVED");
    expect(approved.metadata_only).toBe(true);
    expect(approved.student_reason).toBeNull();
    expect(approved.current_effective_deadline_utc).toBe(
      requestedDeadline.toISOString(),
    );

    const state = await sql.query<{ effective_deadline_utc: Date }>(
      `SELECT effective_deadline_utc FROM project_milestone_states
        WHERE project_id = $1 AND sequence_number = 1`,
      [seed.projectId],
    );
    expect(firstRow(state.rows).effective_deadline_utc.toISOString()).toBe(
      requestedDeadline.toISOString(),
    );

    // Deadline jobs rescheduled for Step 8.
    const jobs = await sql.query<{ job_type: string; status: string }>(
      `SELECT job_type, status FROM scheduled_deadline_jobs
        WHERE project_id = $1 ORDER BY job_type`,
      [seed.projectId],
    );
    expect(jobs.rows.map((j) => j.job_type)).toEqual([
      "OVERDUE_DETECTION",
      "REMINDER_24H",
      "REMINDER_3D",
      "REMINDER_7D",
    ]);
    expect(jobs.rows.every((j) => j.status === "SCHEDULED")).toBe(true);

    // Audit + notifications carry no reason/comment text.
    const audits = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE institution_id = $1
        AND target_entity_id = $2 ORDER BY sequence_num`,
      [seed.institutionId, created.id],
    );
    expect(audits.rows.map((a) => a.action_code)).toEqual([
      "EXTENSION_REQUESTED",
      "EXTENSION_RECOMMENDED",
      "EXTENSION_DECIDED",
    ]);
    for (const type of [
      "EXTENSION_REQUESTED_NOTIFICATION",
      "EXTENSION_RECOMMENDATION_NOTIFICATION",
      "EXTENSION_DECISION_NOTIFICATION",
    ]) {
      const events = await outboxEvents(seed, type);
      expect(events.length).toBeGreaterThan(0);
      expect(JSON.stringify(events)).not.toContain(REASON);
      expect(JSON.stringify(events)).not.toContain(COMMENTS);
    }

    // Submission after approval is on time against the new deadline.
    const version = await submit(seed);
    expect(version.is_late).toBe(false);
  });

  it("AC-F42-03 + one-open + decline/reject paths allow a fresh request", async () => {
    const seed = await seedProject("EXT2");
    await expectCode(
      requestExtension(seed, {
        deadline: new Date(Date.now() + 86_400_000),
      }),
      "VALIDATION_ERROR",
    );
    const created = await requestExtension(seed);
    await expectCode(
      requestExtension(seed),
      "EXTENSION_REQUEST_STATE_CONFLICT",
    );
    const declined = await recommend(seed, created.id, {
      recommendation: "DECLINE",
    });
    expect(declined.status).toBe("DECLINED_BY_SUPERVISOR");
    // Coordinator still cannot approve a declined request.
    await expectCode(
      decide(seed, created.id),
      "EXTENSION_REQUEST_STATE_CONFLICT",
    );
    // Fresh request after decline (decision 15), then reject.
    const second = await requestExtension(seed);
    await recommend(seed, second.id);
    const rejected = await decide(seed, second.id, { decision: "REJECT" });
    expect(rejected.status).toBe("REJECTED_BY_COORDINATOR");
    expect(rejected.approved_extended_deadline_utc).toBeNull();

    // Student tracking shows full history with comments (FR-144).
    const list = await makeServices().extensions.listExtensions({
      ...cmd(seed, seed.ownerId, RoleCode.STUDENT),
      query: { status: "ALL", limit: 50 },
    });
    expect(list.items).toHaveLength(2);
    expect(list.items[0]?.coordinator_comments).toBe(COMMENTS);
    expect(list.items[1]?.supervisor_comments).toBe(COMMENTS);
  });

  it("adjusted recommendation + coordinator override date; overdue clears", async () => {
    const past = new Date(Date.now() - 2 * 86_400_000);
    const seed = await seedProject("EXT3", { milestone1Deadline: past });
    expect((await stateOf(seed, 1)).is_overdue).toBe(true);
    const created = await requestExtension(seed, {
      deadline: new Date(Date.now() + 10 * 86_400_000),
    });
    const adjusted = new Date(Date.now() + 5 * 86_400_000);
    const recommended = await recommend(seed, created.id, { adjusted });
    expect(recommended.supervisor_recommended_deadline_utc).toBe(
      adjusted.toISOString(),
    );
    const approved = await decide(seed, created.id);
    expect(approved.approved_extended_deadline_utc).toBe(
      adjusted.toISOString(),
    );
    expect((await stateOf(seed, 1)).is_overdue).toBe(false);
  });

  it("evidence: coordinator downloads, IA/former supervisor denied; replay returns original", async () => {
    const seed = await seedProject("EXT4", { group: true });
    const token = uniq("token-evidence-");
    const created = await requestExtension(seed, { evidence: true, token });
    const replay = await requestExtension(seed, { evidence: true, token });
    expect(replay.id).toBe(created.id);
    expect(replay.idempotent_replay).toBe(true);

    const objectId = created.supporting_evidence_object_id as string;
    const coordDownload = await makeServices().documents.authorizeDownload({
      ...cmd(
        seed,
        seed.coordinatorId,
        RoleCode.PROJECT_COORDINATOR,
        seed.appointmentId,
      ),
      storageObjectId: objectId,
    });
    expect(coordDownload.storageObject.id).toBe(objectId);

    await expectCode(
      makeServices().documents.authorizeDownload({
        ...cmd(seed, seed.formerSupervisorId, RoleCode.PROJECT_SUPERVISOR),
        storageObjectId: objectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      makeServices().extensions.getExtension({
        ...cmd(seed, seed.formerSupervisorId, RoleCode.PROJECT_SUPERVISOR),
        extensionId: created.id,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Coordinator queue is metadata-only but keeps evidence path.
    const queue = await makeServices().extensions.listCoordinatorExtensions({
      institutionId: seed.institutionId,
      tenantContext: context(
        seed,
        RoleCode.PROJECT_COORDINATOR,
        seed.appointmentId,
      ),
      actor: actor(seed.coordinatorId, RoleCode.PROJECT_COORDINATOR),
      appointmentId: seed.appointmentId,
      query: { status: "OPEN", limit: 50 },
    });
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0]?.student_reason).toBeNull();
    expect(queue.items[0]?.evidence_download_path).toContain(objectId);
  });

  it("closed session is read-only; approved milestone cannot be extended", async () => {
    const closed = await seedProject("EXT5", { sessionStatus: "CLOSED" });
    await expectCode(requestExtension(closed), "CLOSED_ACADEMIC_SESSION_READ_ONLY");
    const list = await makeServices().extensions.listExtensions({
      ...cmd(closed, closed.ownerId, RoleCode.STUDENT),
      query: { status: "ALL", limit: 50 },
    });
    expect(list.items).toHaveLength(0);

    const seed = await seedProject("EXT6");
    await sql.query(
      `UPDATE project_milestone_states SET progress_state = 'APPROVED'
        WHERE project_id = $1 AND sequence_number = 1`,
      [seed.projectId],
    );
    await expectCode(requestExtension(seed), "MILESTONE_ALREADY_APPROVED");
    // Cross-scope milestone is an indistinguishable 404.
    const other = await seedProject("EXT7");
    await expectCode(
      requestExtension(seed, { milestoneId: other.milestone1Id }),
      "RESOURCE_NOT_FOUND",
    );
  });
});
