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
import { SharedDocumentService } from "../../../modules/workspace/shared-document.service.js";
import { SubmissionService } from "../../../modules/workspace/submission.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 5 Step 5 shared group documents (F-37): non-submitter member
 * uploads/revises (AC-F37-01), designated-submitter promotion copies
 * bytes to a new immutable formal object (AC-F37-02, BR-11), file
 * security (AC-F37-03), cross-group/former-supervisor/IA denial,
 * coordinator metadata-only, archive semantics (decision 13).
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
  shared: SharedDocumentService;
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
    shared: new SharedDocumentService({
      dependencies,
      documentService,
      submissionService: submissions,
    }),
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

function base(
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
    groupId: seed.groupId,
  };
}

async function createDoc(
  seed: Seed,
  overrides: {
    userId?: string;
    role?: RoleCode;
    appointmentId?: string | null;
    token?: string;
    title?: string;
    targetMilestoneId?: string;
    originalName?: string;
    bytes?: Buffer<ArrayBuffer>;
  } = {},
) {
  const role = overrides.role ?? RoleCode.STUDENT;
  return makeServices().shared.createSharedDocument({
    ...base(
      seed,
      overrides.userId ?? seed.memberId,
      role,
      overrides.appointmentId ?? null,
    ),
    filePath: await writeUpload(overrides.originalName, overrides.bytes),
    originalName: overrides.originalName ?? "draft_chapter2.pdf",
    idempotencyToken: overrides.token ?? uniq("token-shared-"),
    body: {
      document_title: overrides.title ?? "Chapter Two Draft",
      target_milestone_id: overrides.targetMilestoneId,
      revision_notes: undefined,
    },
  });
}

async function reviseDoc(
  seed: Seed,
  documentId: string,
  overrides: { userId?: string; token?: string; bytes?: Buffer<ArrayBuffer> } = {},
) {
  return makeServices().shared.reviseSharedDocument({
    ...base(seed, overrides.userId ?? seed.ownerId, RoleCode.STUDENT),
    documentId,
    filePath: await writeUpload("draft_chapter2.pdf", overrides.bytes),
    originalName: "draft_chapter2.pdf",
    idempotencyToken: overrides.token ?? uniq("token-revise-"),
    body: { revision_notes: "Incorporated supervisor comments." },
  });
}

function listDocs(
  seed: Seed,
  userId: string,
  role: RoleCode,
  appointmentId: string | null = null,
  status: "ACTIVE" | "ARCHIVED" | "ALL" = "ACTIVE",
) {
  return makeServices().shared.listSharedDocuments({
    ...base(seed, userId, role, appointmentId),
    query: { status, limit: 50 },
  });
}

describe("shared group documents (F-37)", () => {
  it("non-submitter member uploads and revises; no formal submission (AC-F37-01)", async () => {
    const seed = await seedProject("SHARED", { group: true });
    const token = uniq("token-shared-");
    // memberId is the non-designated member; ownerId is the submitter.
    const created = await createDoc(seed, {
      token,
      targetMilestoneId: seed.milestone1Id,
    });
    expect(created.current_revision_number).toBe(1);
    expect(created.document_title).toBe("Chapter Two Draft");
    expect(created.target_milestone_sequence_number).toBe(1);
    expect(created.latest_revision.uploaded_by_user_id).toBe(seed.memberId);
    expect(created.latest_revision.download_path).toContain("/download");

    const replay = await createDoc(seed, { token });
    expect(replay.id).toBe(created.id);
    expect(replay.idempotent_replay).toBe(true);

    const revised = await reviseDoc(seed, created.id, {
      bytes: Buffer.from("%PDF-1.7\n%chapter-two-v2\n", "ascii"),
    });
    expect(revised.current_revision_number).toBe(2);
    expect(revised.latest_revision.revision_notes).toContain("supervisor");

    const detail = await makeServices().shared.getSharedDocument({
      ...base(seed, seed.supervisorId, RoleCode.PROJECT_SUPERVISOR),
      documentId: created.id,
    });
    expect(detail.revisions).toHaveLength(2);
    expect(detail.revisions[0]?.uploaded_by_user_id).toBe(seed.memberId);
    expect(detail.metadata_only).toBe(false);

    const listed = await listDocs(seed, seed.ownerId, RoleCode.STUDENT);
    expect(listed.items).toHaveLength(1);

    // Uploading shared drafts never creates a formal version (BR-08).
    const versions = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM submission_versions WHERE project_id = $1`,
      [seed.projectId],
    );
    expect(firstRow(versions.rows).n).toBe("0");
    expect((await stateOf(seed, 1)).progress_state).toBe(
      "IN_PROGRESS_NOT_SUBMITTED",
    );

    const outbox = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE event_type = 'SHARED_DOCUMENT_NOTIFICATION' AND aggregate_id = $1`,
      [created.id],
    );
    expect(outbox.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(outbox.rows)).not.toContain("Chapter Two Draft");
    const audit = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs
        WHERE target_entity_id = $1 AND action_code LIKE 'SHARED_DOCUMENT_%'
        ORDER BY created_at`,
      [created.id],
    );
    expect(audit.rows.map((r) => r.action_code)).toEqual([
      "SHARED_DOCUMENT_CREATED",
      "SHARED_DOCUMENT_REVISED",
    ]);
  });

  it("denies cross-group, former supervisor and IA; coordinator metadata-only", async () => {
    const seed = await seedProject("DENY", { group: true });
    const other = await seedProject("OTHER", { group: true });
    const created = await createDoc(seed);

    // A student from another group/project (same tenant check via seed
    // institution mismatch reads as scope denial / not found).
    await expectCode(
      makeServices().shared.listSharedDocuments({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.STUDENT),
        actor: actor(other.ownerId, RoleCode.STUDENT),
        appointmentId: null,
        groupId: seed.groupId,
        query: { status: "ACTIVE", limit: 50 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      listDocs(seed, seed.formerSupervisorId, RoleCode.PROJECT_SUPERVISOR),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      listDocs(seed, seed.ownerId, RoleCode.INSTITUTIONAL_ADMIN),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Supervisor reads but cannot upload.
    await expectCode(
      createDoc(seed, {
        userId: seed.supervisorId,
        role: RoleCode.PROJECT_SUPERVISOR,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Coordinator: metadata-only list/detail, no upload, no download.
    const coordList = await listDocs(
      seed,
      seed.coordinatorId,
      RoleCode.PROJECT_COORDINATOR,
      seed.appointmentId,
    );
    expect(coordList.metadata_only).toBe(true);
    expect(coordList.items[0]?.document_title).toBeNull();
    expect(coordList.items[0]?.latest_revision.sanitized_file_name).toBeNull();
    expect(coordList.items[0]?.latest_revision.download_path).toBeNull();
    expect(coordList.items[0]?.current_revision_number).toBe(1);
    await expectCode(
      createDoc(seed, {
        userId: seed.coordinatorId,
        role: RoleCode.PROJECT_COORDINATOR,
        appointmentId: seed.appointmentId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      makeServices().documents.authorizeDownload({
        institutionId: seed.institutionId,
        tenantContext: context(
          seed,
          RoleCode.PROJECT_COORDINATOR,
          seed.appointmentId,
        ),
        actor: actor(seed.coordinatorId, RoleCode.PROJECT_COORDINATOR),
        appointmentId: seed.appointmentId,
        storageObjectId: created.latest_revision.storage_object_id,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
  });

  it("enforces file security, metadata patch and archive semantics (AC-F37-03, decision 13)", async () => {
    const seed = await seedProject("ARCHIVE", { group: true });
    await expectCode(
      createDoc(seed, {
        originalName: "draft.zip",
        bytes: Buffer.from("PK\x03\x04zip-bytes", "ascii"),
      }),
      "UNSUPPORTED_FILE_EXTENSION",
    );
    await expectCode(
      createDoc(seed, {
        originalName: "draft.pdf",
        bytes: Buffer.from("MZ executable bytes", "ascii"),
      }),
      "FILE_MAGIC_BYTE_MISMATCH",
    );

    const created = await createDoc(seed);
    const patched = await makeServices().shared.patchSharedDocument({
      ...base(seed, seed.memberId, RoleCode.STUDENT),
      documentId: created.id,
      body: {
        document_title: "Chapter Two Final Draft",
        target_milestone_id: seed.milestone1Id,
      },
    });
    expect(patched.document_title).toBe("Chapter Two Final Draft");
    expect(patched.target_milestone_id).toBe(seed.milestone1Id);
    const noop = await makeServices().shared.patchSharedDocument({
      ...base(seed, seed.memberId, RoleCode.STUDENT),
      documentId: created.id,
      body: { document_title: "Chapter Two Final Draft" },
    });
    expect(noop.updated_at).toBe(patched.updated_at);

    const archived = await makeServices().shared.archiveSharedDocument({
      ...base(seed, seed.memberId, RoleCode.STUDENT),
      documentId: created.id,
    });
    expect(archived.status).toBe("ARCHIVED");
    expect(
      (await listDocs(seed, seed.ownerId, RoleCode.STUDENT)).items,
    ).toHaveLength(0);
    expect(
      (await listDocs(seed, seed.ownerId, RoleCode.STUDENT, null, "ARCHIVED"))
        .items,
    ).toHaveLength(1);
    await expectCode(
      reviseDoc(seed, created.id),
      "SHARED_DOCUMENT_STATE_CONFLICT",
    );
    // Archived revisions remain member-downloadable (decision 13).
    const download = await makeServices().documents.authorizeDownload({
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.STUDENT),
      actor: actor(seed.ownerId, RoleCode.STUDENT),
      appointmentId: null,
      storageObjectId: created.latest_revision.storage_object_id,
    });
    expect(download.storageObject.id).toBe(
      created.latest_revision.storage_object_id,
    );
  });

  it("designated submitter promotes a revision; formal copy survives archive (AC-F37-02, BR-11)", async () => {
    const seed = await seedProject("PROMOTE", { group: true });
    const created = await createDoc(seed, {
      targetMilestoneId: seed.milestone1Id,
    });
    await reviseDoc(seed, created.id, {
      bytes: Buffer.from("%PDF-1.7\n%chapter-two-v2\n", "ascii"),
    });

    // Non-designated member cannot promote (BR-08).
    await expectCode(
      makeServices().shared.promoteSharedDocument({
        ...base(seed, seed.memberId, RoleCode.STUDENT),
        documentId: created.id,
        idempotencyToken: uniq("token-promote-"),
        body: { milestone_id: seed.milestone1Id, submission_notes: undefined, revision_summary: undefined },
      }),
      "BR_08_DESIGNATED_SUBMITTER_ONLY",
    );

    const version = await makeServices().shared.promoteSharedDocument({
      ...base(seed, seed.ownerId, RoleCode.STUDENT),
      documentId: created.id,
      idempotencyToken: uniq("token-promote-"),
      body: { milestone_id: seed.milestone1Id, revision_number: 2, submission_notes: undefined, revision_summary: undefined },
    });
    expect(version.version_number).toBe(1);
    expect(version.progress_state).toBe("SUBMITTED_AWAITING_REVIEW");
    expect(version.submission_notes).toContain(created.id);
    // Copied, never aliased: a different, immutable storage object.
    expect(version.storage_object_id).not.toBe(
      created.latest_revision.storage_object_id,
    );
    const formal = await sql.query<{
      is_immutable_formal_version: boolean;
      document_category: string;
      sha256_checksum: string;
    }>(
      `SELECT is_immutable_formal_version, document_category, sha256_checksum
         FROM storage_objects WHERE id = $1`,
      [version.storage_object_id],
    );
    expect(firstRow(formal.rows).is_immutable_formal_version).toBe(true);
    expect(firstRow(formal.rows).document_category).toBe(
      "MILESTONE_SUBMISSION",
    );
    const audit = await sql.query<{ resulting_state_jsonb: Record<string, unknown> }>(
      `SELECT resulting_state_jsonb FROM audit_logs
        WHERE action_code = 'SUBMISSION_VERSION_CREATED' AND target_entity_id = $1`,
      [version.id],
    );
    expect(
      firstRow(audit.rows).resulting_state_jsonb
        .promoted_from_shared_document_id,
    ).toBe(created.id);
    const notified = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM transactional_outbox_events
        WHERE event_type = 'SUBMISSION_RECEIVED_NOTIFICATION' AND aggregate_id = $1`,
      [version.id],
    );
    expect(firstRow(notified.rows).n).toBe("1");

    // Archiving the shared document cannot affect the formal version.
    await makeServices().shared.archiveSharedDocument({
      ...base(seed, seed.ownerId, RoleCode.STUDENT),
      documentId: created.id,
    });
    const download = await makeServices().documents.authorizeDownload({
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.PROJECT_SUPERVISOR),
      actor: actor(seed.supervisorId, RoleCode.PROJECT_SUPERVISOR),
      appointmentId: null,
      storageObjectId: version.storage_object_id,
    });
    expect(download.storageObject.is_immutable_formal_version).toBe(true);
    await expectCode(
      makeServices().shared.promoteSharedDocument({
        ...base(seed, seed.ownerId, RoleCode.STUDENT),
        documentId: created.id,
        idempotencyToken: uniq("token-promote-"),
        body: { milestone_id: seed.milestone1Id, submission_notes: undefined, revision_summary: undefined },
      }),
      "SHARED_DOCUMENT_STATE_CONFLICT",
    );
  });

  it("closed session is read-only for shared documents (decision 20)", async () => {
    const seed = await seedProject("CLOSED", {
      group: true,
      sessionStatus: "CLOSED",
    });
    await expectCode(createDoc(seed), "CLOSED_ACADEMIC_SESSION_READ_ONLY");
    const listed = await listDocs(seed, seed.ownerId, RoleCode.STUDENT);
    expect(listed.items).toHaveLength(0);
  });
});
