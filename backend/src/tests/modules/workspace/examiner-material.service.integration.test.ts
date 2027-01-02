import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  AssessmentSubmissionStatus,
  examinationPackageDtoSchema,
  examinerProjectListDtoSchema,
  RoleCode,
} from "@clario/shared-contracts";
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
import { AssessmentStructureService } from "../../../modules/workspace/assessment-structure.service.js";
import {
  DocumentService,
  type WorkspaceDependencies,
} from "../../../modules/workspace/document.service.js";
import { ExaminerMaterialService } from "../../../modules/workspace/examiner-material.service.js";
import type { ListExaminerProjectsQuery } from "../../../modules/workspace/examiner-material.schemas.js";

/**
 * Slice 6 Step 3 examiner material access (F-50): assigned list +
 * filters (FR-169), examination package + valid final-document
 * download (AC-F50-01), blindness with seeded supervisor/co-examiner
 * scores + penalty + feedback (AC-F50-02, BR-17, decision 12),
 * removed examiner (AC-F50-03), unassigned (AC-F48-02), intermediate
 * /feedback/earlier-final denial (AC-F77-03), IA/PA denial,
 * cross-tenant 404, coordinator metadata-only unchanged, granted +
 * denied download audit (FR-268).
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const FINAL_BYTES = Buffer.from("%PDF-1.7\n%final-dissertation\n", "ascii");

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
  adminId: string;
  departmentId: string;
  programmeId: string;
  sessionId: string;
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

async function seedScope(code: string): Promise<Seed> {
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
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE') RETURNING id`,
    [institutionId, firstRow(faculty.rows).id, firstRow(department.rows).id, `Prog ${tag}`, tag.slice(0, 20)],
  );
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', 'ACTIVE') RETURNING id`,
    [institutionId, `2026/2027-${tag}`],
  );
  const coordinatorId = await seedUser(institutionId, "COORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [institutionId, coordinatorId, firstRow(programme.rows).id, firstRow(session.rows).id, adminId],
  );
  return {
    institutionId,
    adminId,
    departmentId: firstRow(department.rows).id,
    programmeId: firstRow(programme.rows).id,
    sessionId: firstRow(session.rows).id,
    coordinatorId,
    appointmentId: firstRow(appointment.rows).id,
  };
}

interface ExaminedProject {
  projectId: string;
  studentId: string;
  registrationId: string;
  supervisorId: string;
  examinerId: string;
  appointmentId: string;
  finalObjectId: string;
  earlierFinalObjectId: string;
  interimObjectId: string;
  feedbackObjectId: string;
  sharedObjectId: string;
}

async function seedStorageObject(
  seed: Seed,
  projectId: string,
  uploadedBy: string,
  category: string,
  fileName: string,
  bytes?: Buffer,
): Promise<string> {
  const key = `${seed.institutionId}/${projectId}/${uniq("obj")}-${fileName}`;
  if (bytes !== undefined) {
    const destination = join(storageRoot, key);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, bytes);
  }
  const row = await sql.query<{ id: string }>(
    `INSERT INTO storage_objects
       (institution_id, project_id, uploaded_by_user_id, document_category,
        storage_bucket, storage_object_key, sanitized_file_name,
        validated_extension, validated_mime_type, file_size_bytes,
        sha256_checksum, malware_scan_status, encryption_key_ref,
        upload_idempotency_token, is_immutable_formal_version)
     VALUES ($1,$2,$3,$4,'clario-local',$5,$6,'pdf','application/pdf',$7,
             $8,'CLEAN','local-filesystem-dev-only',$9,TRUE)
     RETURNING id`,
    [
      seed.institutionId,
      projectId,
      uploadedBy,
      category,
      key,
      fileName,
      bytes?.length ?? 1024,
      "a".repeat(64),
      uniq("token-"),
    ],
  );
  return firstRow(row.rows).id;
}

async function seedMilestone(
  seed: Seed,
  sequence: number,
  title: string,
  type: string,
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO programme_milestones
       (institution_id, programme_id, academic_session_id, sequence_number,
        title, milestone_type, description_and_requirements,
        permitted_extensions, programme_deadline_utc, created_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,$6,'Requirements.',$7,'2027-05-01T22:59:00Z',$8)
     RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId, sequence, title, type, ["pdf"], seed.coordinatorId],
  );
  return firstRow(row.rows).id;
}

async function seedState(
  seed: Seed,
  projectId: string,
  milestoneId: string,
  sequence: number,
  progressState: string,
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO project_milestone_states
       (institution_id, project_id, milestone_id, sequence_number,
        progress_state, effective_deadline_utc, is_overdue, latest_version_number)
     VALUES ($1,$2,$3,$4,$5,'2027-05-01T22:59:00Z',FALSE,2) RETURNING id`,
    [seed.institutionId, projectId, milestoneId, sequence, progressState],
  );
  return firstRow(row.rows).id;
}

async function seedVersion(
  seed: Seed,
  projectId: string,
  milestoneId: string,
  stateId: string,
  versionNumber: number,
  objectId: string,
  submittedBy: string,
  decision: string,
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO submission_versions
       (institution_id, project_id, milestone_id, project_milestone_state_id,
        version_number, storage_object_id, submitted_by_user_id,
        submission_notes, revision_summary_note, effective_deadline_at_receipt, is_late,
        late_duration_minutes, late_duration_days_ceil, review_decision,
        idempotency_upload_token)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'secret submission notes',$10,
             '2027-05-01T22:59:00Z',TRUE,2880,2,$8,$9) RETURNING id`,
    [seed.institutionId, projectId, milestoneId, stateId, versionNumber, objectId, submittedBy, decision, uniq("version-token-"), versionNumber > 1 ? "Revision summary addressing feedback." : null],
  );
  return firstRow(row.rows).id;
}

async function appointExaminer(
  seed: Seed,
  projectId: string,
  examinerId: string,
  assessmentStatus = "PENDING",
  scores?: { document: string; defence: string; total: string },
): Promise<string> {
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO examiner_appointments
       (institution_id, programme_id, academic_session_id, project_id,
        examiner_user_id, status, appointed_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6) RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId, projectId, examinerId, seed.coordinatorId],
  );
  const appointmentId = firstRow(appointment.rows).id;
  await sql.query(
    `INSERT INTO examiner_assessments
       (institution_id, project_id, examiner_appointment_id, examiner_user_id,
        document_subtotal_score, defence_subtotal_score, examiner_total_score,
        formal_examination_feedback, status, submitted_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      seed.institutionId,
      projectId,
      appointmentId,
      examinerId,
      scores?.document ?? "0.0000",
      scores?.defence ?? "0.0000",
      scores?.total ?? "0.0000",
      scores === undefined ? null : "secret co-examiner feedback",
      assessmentStatus,
      assessmentStatus === "SUBMITTED" ? new Date() : null,
    ],
  );
  return appointmentId;
}

/**
 * One fully examined individual project with every blindness secret
 * seeded: supervisor score, co-examiner score/feedback, late
 * penalty, supervisory discussion, supervisor rubric criterion.
 */
async function seedExaminedProject(
  seed: Seed,
  examinerId: string,
  options: { defenceDate?: string; ownStatus?: string } = {},
): Promise<ExaminedProject> {
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, lifecycle_status)
     VALUES ($1,$2,$3,'INDIVIDUAL','Approved topic title','UNDER_EXAMINATION')
     RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId],
  );
  const projectId = firstRow(project.rows).id;
  const studentId = await seedUser(seed.institutionId, "STUD");
  const registration = await sql.query<{ id: string }>(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, cohort_status, arrangement_type, project_id,
        registered_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,'ALLOCATED','INDIVIDUAL',$6,$7) RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId, studentId, `${uniq("MAT")}/001`, projectId, seed.coordinatorId],
  );
  const registrationId = firstRow(registration.rows).id;

  await sql.query(
    `INSERT INTO topic_proposals
       (institution_id, programme_id, academic_session_id, project_id,
        proposed_title, problem_statement, objectives, methodology,
        submitted_by_user_id, status, supervisor_feedback)
     VALUES ($1,$2,$3,$4,'Approved topic title',
             'Approved abstract problem statement text with sufficient length.',
             'Objectives text here.','Methodology text.',$5,'APPROVED',
             'secret supervisor topic feedback')`,
    [seed.institutionId, seed.programmeId, seed.sessionId, projectId, studentId],
  );

  const supervisorId = await seedUser(seed.institutionId, "SUPER");
  const record = await sql.query<{ id: string }>(
    `INSERT INTO supervisor_records
       (institution_id, user_id, primary_department_id, academic_title, eligibility_status)
     VALUES ($1,$2,$3,'Dr.','AVAILABLE') RETURNING id`,
    [seed.institutionId, supervisorId, seed.departmentId],
  );
  await sql.query(
    `INSERT INTO project_supervision_history
       (institution_id, programme_id, academic_session_id, project_id,
        supervisor_user_id, supervisor_record_id, assignment_status,
        assigned_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7)`,
    [seed.institutionId, seed.programmeId, seed.sessionId, projectId, supervisorId, firstRow(record.rows).id, seed.coordinatorId],
  );
  await sql.query(`UPDATE projects SET current_supervisor_user_id = $1 WHERE id = $2`, [supervisorId, projectId]);

  const interimMilestoneId = await seedMilestone(seed, 1, "Chapter One", "INTERIM");
  const finalMilestoneId = await seedMilestone(seed, 2, "Final Submission", "FINAL_SUBMISSION");
  const interimStateId = await seedState(seed, projectId, interimMilestoneId, 1, "APPROVED");
  const finalStateId = await seedState(seed, projectId, finalMilestoneId, 2, "APPROVED");

  const interimObjectId = await seedStorageObject(seed, projectId, studentId, "MILESTONE_SUBMISSION", "chapter-one.pdf");
  const feedbackObjectId = await seedStorageObject(seed, projectId, supervisorId, "SUPERVISOR_FEEDBACK_ATTACHMENT", "annotated-feedback.pdf");
  const sharedObjectId = await seedStorageObject(seed, projectId, studentId, "SHARED_GROUP_WORKING_DOC", "working-draft.pdf");
  const earlierFinalObjectId = await seedStorageObject(seed, projectId, studentId, "FINAL_PROJECT_SUBMISSION", "final-v1.pdf");
  const finalObjectId = await seedStorageObject(seed, projectId, studentId, "FINAL_PROJECT_SUBMISSION", "final-dissertation.pdf", FINAL_BYTES);

  const interimVersionId = await seedVersion(seed, projectId, interimMilestoneId, interimStateId, 1, interimObjectId, studentId, "APPROVED");
  await seedVersion(seed, projectId, finalMilestoneId, finalStateId, 1, earlierFinalObjectId, studentId, "REVISIONS_REQUESTED");
  const finalVersionId = await seedVersion(seed, projectId, finalMilestoneId, finalStateId, 2, finalObjectId, studentId, "APPROVED");
  await sql.query(
    `UPDATE project_milestone_states
        SET approved_version_id = $1, approved_at = NOW() WHERE id = $2`,
    [finalVersionId, finalStateId],
  );
  await sql.query(
    `UPDATE project_milestone_states
        SET approved_version_id = $1, approved_at = NOW() WHERE id = $2`,
    [interimVersionId, interimStateId],
  );

  await sql.query(
    `INSERT INTO submission_discussions
       (institution_id, project_id, submission_version_id, author_user_id,
        author_role, entry_type, comment_body, annotated_attachment_object_id)
     VALUES ($1,$2,$3,$4,'PROJECT_SUPERVISOR','FORMAL_REVIEW_FEEDBACK',
             'secret supervisory feedback discussion',$5)`,
    [seed.institutionId, projectId, interimVersionId, supervisorId, feedbackObjectId],
  );
  await sql.query(
    `INSERT INTO project_late_penalties
       (institution_id, project_id, submission_version_id, late_duration_minutes,
        calculated_penalty_marks, effective_penalty_marks)
     VALUES ($1,$2,$3,2880,'7.7777','7.7777')`,
    [seed.institutionId, projectId, finalVersionId],
  );
  await sql.query(
    `INSERT INTO supervisor_assessments
       (institution_id, project_id, student_registration_id, student_user_id,
        supervisor_user_id, supervisor_total_score, qualitative_feedback,
        status, submitted_at)
     VALUES ($1,$2,$3,$4,$5,'27.1234','secret supervisor assessment feedback',
             'SUBMITTED',NOW())`,
    [seed.institutionId, projectId, registrationId, studentId, supervisorId],
  );

  const defenceDate = options.defenceDate ?? "2027-05-20";
  await sql.query(
    `INSERT INTO defence_schedules
       (institution_id, programme_id, academic_session_id, project_id,
        defence_date, start_time_utc, end_time_utc, venue_location,
        instructions_notes, status, scheduled_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'Engineering Lecture Theatre 2',
             'Bring three printed copies','SCHEDULED',$8)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      projectId,
      defenceDate,
      `${defenceDate}T09:00:00Z`,
      `${defenceDate}T09:45:00Z`,
      seed.coordinatorId,
    ],
  );

  const appointmentId = await appointExaminer(
    seed,
    projectId,
    examinerId,
    options.ownStatus ?? "PENDING",
  );
  const coExaminerId = await seedUser(seed.institutionId, "COEXAM");
  await appointExaminer(seed, projectId, coExaminerId, "SUBMITTED", {
    document: "36.4321",
    defence: "25.0000",
    total: "61.4321",
  });

  return {
    projectId,
    studentId,
    registrationId,
    supervisorId,
    examinerId,
    appointmentId,
    finalObjectId,
    earlierFinalObjectId,
    interimObjectId,
    feedbackObjectId,
    sharedObjectId,
  };
}

async function seedStructure(seed: Seed): Promise<void> {
  const criterion = (id: string, title: string, max: string) => [
    { criterion_id: id, title, description: null, max_marks: max, sequence_order: 1 },
  ];
  await sql.query(
    `INSERT INTO assessment_structures
       (institution_id, programme_id, academic_session_id,
        supervisor_criteria_jsonb, examiner_document_criteria_jsonb,
        examiner_defence_criteria_jsonb, grade_scale_bands_jsonb,
        updated_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      JSON.stringify(criterion("supervisor-secret", "Secret supervisor criterion", "30.0000")),
      JSON.stringify(criterion("document-quality", "Document quality", "40.0000")),
      JSON.stringify(criterion("defence-presentation", "Defence presentation", "30.0000")),
      JSON.stringify([
        { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "FAIL" },
        { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: "PASS" },
      ]),
      seed.coordinatorId,
    ],
  );
}

function makeDeps(): WorkspaceDependencies {
  return {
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
}

function makeServices() {
  const deps = makeDeps();
  const assessmentStructureService = new AssessmentStructureService({ dependencies: deps });
  return {
    material: new ExaminerMaterialService({ dependencies: deps, assessmentStructureService }),
    documents: new DocumentService({ dependencies: deps }),
  };
}

function cmd(seed: Seed, userId: string, role: RoleCode, appointmentId: string | null = null) {
  const tenantContext: TenantContext = {
    institutionId: seed.institutionId,
    isPlatformAdmin: role === RoleCode.PLATFORM_ADMIN,
    activeRole: role,
    coordinatorAppointmentId: appointmentId,
  };
  return {
    institutionId: seed.institutionId,
    tenantContext,
    actor: { userId, activeRole: role, ip: "127.0.0.1" },
    appointmentId,
  };
}

function query(overrides: Partial<ListExaminerProjectsQuery> = {}): ListExaminerProjectsQuery {
  return { limit: 25, ...overrides };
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

const SECRETS = [
  "27.1234",
  "61.4321",
  "36.4321",
  "7.7777",
  "secret supervisor",
  "secret co-examiner",
  "secret supervisory",
  "Secret supervisor criterion",
  "supervisor-secret",
  "secret submission notes",
  "chapter-one.pdf",
  "annotated-feedback.pdf",
  "final-v1.pdf",
  "working-draft.pdf",
];

function expectBlind(wire: unknown) {
  const text = JSON.stringify(wire);
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
  const lower = text.toLowerCase();
  for (const forbidden of ["penalty", "supervisor_criteria", "total_score", "subtotal", "feedback", "discussion"]) {
    expect(lower).not.toContain(forbidden);
  }
}

beforeAll(async () => {
  storageRoot = await mkdtemp(join(os.tmpdir(), "clario-examiner-"));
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

describe("examiner material access (F-50)", () => {
  it("AC-F50-01/02: assigned list + package + valid download, blindness pinned", async () => {
    const seed = await seedScope("EM1");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedExaminedProject(seed, examinerId);
    const { material, documents } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);

    const listed = await material.listProjects({ ...examinerCmd, query: query() });
    expect(examinerProjectListDtoSchema.parse(listed)).toEqual(listed);
    expect(listed.total_assigned_projects).toBe(1);
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]?.project_id).toBe(examined.projectId);
    expect(listed.items[0]?.approved_topic_title).toBe("Approved topic title");
    expect(listed.items[0]?.students).toHaveLength(1);
    expect(listed.items[0]?.defence_schedule?.venue_location).toBe(
      "Engineering Lecture Theatre 2",
    );
    expect(listed.items[0]?.assessment_status).toBe("PENDING");
    expect(listed.items[0]?.final_document_available).toBe(true);
    expectBlind(listed);

    const pkg = await material.getPackage({ ...examinerCmd, projectId: examined.projectId });
    expect(examinationPackageDtoSchema.parse(pkg)).toEqual(pkg);
    expect(pkg.abstract).toBe(
      "Approved abstract problem statement text with sufficient length.",
    );
    expect(pkg.final_document?.storage_object_id).toBe(examined.finalObjectId);
    expect(pkg.final_document?.version_number).toBe(2);
    expect(pkg.final_document?.file_name).toBe("final-dissertation.pdf");
    expect(pkg.final_document?.download_path).toBe(
      `/api/v1/documents/${examined.finalObjectId}/download`,
    );
    expect(pkg.defence_schedule?.instructions_notes).toBe(
      "Bring three printed copies",
    );
    expect(pkg.assessment_structure.is_configured).toBe(true);
    expect(pkg.assessment_structure.examiner_document_criteria[0]?.title).toBe(
      "Document quality",
    );
    expect(pkg.assessment_structure.examiner_defence_criteria[0]?.title).toBe(
      "Defence presentation",
    );
    expectBlind(pkg);

    // Valid download path: bytes stream, granted download audited.
    const authorized = await documents.authorizeDownload({
      ...examinerCmd,
      storageObjectId: examined.finalObjectId,
    });
    const stream = await documents.openDownloadStream(authorized.key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks)).toEqual(FINAL_BYTES);
    const audits = await sql.query<{ action_code: string; outcome: string }>(
      `SELECT action_code, outcome FROM audit_logs WHERE institution_id = $1 ORDER BY sequence_num`,
      [seed.institutionId],
    );
    expect(audits.rows).toEqual([
      { action_code: "DOCUMENT_DOWNLOADED", outcome: "SUCCESS" },
    ]);

    // Blindness holds after the examiner submits their own scores.
    await sql.query(
      `UPDATE examiner_assessments
          SET status = 'SUBMITTED', document_subtotal_score = '33.3333',
              defence_subtotal_score = '22.2222', examiner_total_score = '55.5555',
              formal_examination_feedback = 'my own secret feedback',
              submitted_at = NOW()
        WHERE examiner_appointment_id = $1`,
      [examined.appointmentId],
    );
    const afterSubmit = await material.getPackage({
      ...examinerCmd,
      projectId: examined.projectId,
    });
    expect(afterSubmit.assessment_status).toBe("SUBMITTED");
    expectBlind(afterSubmit);
    expect(JSON.stringify(afterSubmit)).not.toContain("55.5555");
    expect(JSON.stringify(afterSubmit)).not.toContain("my own secret");
  });

  it("FR-169 filters: programme/session/defence date/own status + pagination", async () => {
    const seed = await seedScope("EM2");
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const first = await seedExaminedProject(seed, examinerId, { defenceDate: "2027-05-20" });
    // Second scope milestones would clash; second project in same scope
    // reuses milestone titles -> seed in a fresh scope instead and
    // appoint the same examiner is impossible cross-tenant, so use a
    // second project with manual minimal rows in this scope.
    const secondProject = await sql.query<{ id: string }>(
      `INSERT INTO projects
         (institution_id, programme_id, academic_session_id, project_type,
          approved_topic_title, lifecycle_status)
       VALUES ($1,$2,$3,'GROUP','Group topic','UNDER_EXAMINATION') RETURNING id`,
      [seed.institutionId, seed.programmeId, seed.sessionId],
    );
    const secondProjectId = firstRow(secondProject.rows).id;
    const group = await sql.query<{ id: string }>(
      `INSERT INTO project_groups
         (institution_id, programme_id, academic_session_id, project_id,
          group_code, created_by_coordinator_id)
       VALUES ($1,$2,$3,$4,'GRP-01',$5) RETURNING id`,
      [seed.institutionId, seed.programmeId, seed.sessionId, secondProjectId, seed.coordinatorId],
    );
    const groupId = firstRow(group.rows).id;
    for (const designated of [true, false]) {
      const studentId = await seedUser(seed.institutionId, "GSTUD");
      const registration = await sql.query<{ id: string }>(
        `INSERT INTO student_project_registrations
           (institution_id, programme_id, academic_session_id, student_user_id,
            matriculation_number, cohort_status, arrangement_type, project_id,
            group_id, registered_by_coordinator_id)
         VALUES ($1,$2,$3,$4,$5,'ALLOCATED','GROUP',$6,$7,$8) RETURNING id`,
        [seed.institutionId, seed.programmeId, seed.sessionId, studentId, `${uniq("GMAT")}/001`, secondProjectId, groupId, seed.coordinatorId],
      );
      await sql.query(
        `INSERT INTO project_group_members
           (institution_id, group_id, project_id, student_registration_id,
            student_user_id, is_designated_submitter, member_status,
            designated_by_coordinator_id)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7)`,
        [seed.institutionId, groupId, secondProjectId, firstRow(registration.rows).id, studentId, designated, seed.coordinatorId],
      );
    }
    await sql.query(
      `INSERT INTO defence_schedules
         (institution_id, programme_id, academic_session_id, project_id,
          defence_date, start_time_utc, end_time_utc, venue_location,
          status, scheduled_by_coordinator_id)
       VALUES ($1,$2,$3,$4,'2027-05-21','2027-05-21T09:00:00Z',
               '2027-05-21T09:45:00Z','Computer Lab 1','SCHEDULED',$5)`,
      [seed.institutionId, seed.programmeId, seed.sessionId, secondProjectId, seed.coordinatorId],
    );
    await appointExaminer(seed, secondProjectId, examinerId, "DRAFT");

    const { material } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    const all = await material.listProjects({ ...examinerCmd, query: query() });
    expect(all.total_assigned_projects).toBe(2);
    expect(all.items.map((i) => i.project_id)).toEqual([first.projectId, secondProjectId]);
    const groupItem = all.items[1];
    expect(groupItem?.group_code).toBe("GRP-01");
    expect(groupItem?.students).toHaveLength(2);
    expect(groupItem?.students.filter((s) => s.is_designated_submitter)).toHaveLength(1);
    expect(groupItem?.final_document_available).toBe(false);

    const byDate = await material.listProjects({
      ...examinerCmd,
      query: query({ defence_date: "2027-05-21" }),
    });
    expect(byDate.items.map((i) => i.project_id)).toEqual([secondProjectId]);
    const byStatus = await material.listProjects({
      ...examinerCmd,
      query: query({ assessment_status: AssessmentSubmissionStatus.DRAFT }),
    });
    expect(byStatus.items.map((i) => i.project_id)).toEqual([secondProjectId]);
    const byProgramme = await material.listProjects({
      ...examinerCmd,
      query: query({ programme_id: seed.programmeId, academic_session_id: seed.sessionId }),
    });
    expect(byProgramme.items).toHaveLength(2);
    const wrongProgramme = await material.listProjects({
      ...examinerCmd,
      query: query({ programme_id: first.projectId }),
    });
    expect(wrongProgramme.items).toHaveLength(0);
    expect(wrongProgramme.total_assigned_projects).toBe(2);

    const page1 = await material.listProjects({ ...examinerCmd, query: query({ limit: 1 }) });
    expect(page1.items).toHaveLength(1);
    expect(page1.has_more).toBe(true);
    expect(page1.next_cursor).toBe(first.projectId);
    const page2 = await material.listProjects({
      ...examinerCmd,
      query: query({ limit: 1, cursor: page1.next_cursor ?? undefined }),
    });
    expect(page2.items.map((i) => i.project_id)).toEqual([secondProjectId]);
    expect(page2.has_more).toBe(false);
    await expectCode(
      material.listProjects({ ...examinerCmd, query: query({ cursor: seed.programmeId }) }),
      "VALIDATION_ERROR",
    );

    // Group package: roster + no final document yet, default rubric.
    const pkg = await material.getPackage({ ...examinerCmd, projectId: secondProjectId });
    expect(pkg.final_document).toBeNull();
    expect(pkg.students).toHaveLength(2);
    expect(pkg.assessment_structure.is_configured).toBe(false);
    expect(pkg.assessment_structure.examiner_document_max_marks).toBe("40.0000");
    expectBlind(pkg);
  });

  it("AC-F77-03 + AC-F48-02: intermediate/feedback/earlier-final/shared and unassigned denied + audited", async () => {
    const seed = await seedScope("EM3");
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedExaminedProject(seed, examinerId);
    const unassignedId = await seedUser(seed.institutionId, "UNASSIGNED");
    const { material, documents } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);

    for (const objectId of [
      examined.interimObjectId,
      examined.feedbackObjectId,
      examined.earlierFinalObjectId,
      examined.sharedObjectId,
    ]) {
      await expectCode(
        documents.authorizeDownload({ ...examinerCmd, storageObjectId: objectId }),
        "OUT_OF_ASSIGNMENT_SCOPE",
      );
    }

    const unassignedCmd = cmd(seed, unassignedId, RoleCode.PROJECT_EXAMINER);
    const listed = await material.listProjects({ ...unassignedCmd, query: query() });
    expect(listed.items).toHaveLength(0);
    await expectCode(
      material.getPackage({ ...unassignedCmd, projectId: examined.projectId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      documents.authorizeDownload({ ...unassignedCmd, storageObjectId: examined.finalObjectId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );

    const denied = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM audit_logs
        WHERE institution_id = $1 AND action_code = 'DOCUMENT_DOWNLOAD_DENIED'
          AND outcome = 'DENIED'`,
      [seed.institutionId],
    );
    expect(Number(firstRow(denied.rows).count)).toBe(5);
  });

  it("AC-F50-03: removed examiner loses list/package/download immediately", async () => {
    const seed = await seedScope("EM4");
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedExaminedProject(seed, examinerId);
    const { material, documents } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    expect(
      (await material.listProjects({ ...examinerCmd, query: query() })).items,
    ).toHaveLength(1);

    await sql.query(
      `UPDATE examiner_appointments
          SET status = 'REMOVED', removed_at = NOW(),
              removal_reason = 'Replaced by coordinator decision'
        WHERE id = $1`,
      [examined.appointmentId],
    );
    expect(
      (await material.listProjects({ ...examinerCmd, query: query() })).items,
    ).toHaveLength(0);
    await expectCode(
      material.getPackage({ ...examinerCmd, projectId: examined.projectId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      documents.authorizeDownload({ ...examinerCmd, storageObjectId: examined.finalObjectId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
  });

  it("IA/PA denied, coordinator metadata-only unchanged, cross-tenant 404", async () => {
    const seed = await seedScope("EM5");
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedExaminedProject(seed, examinerId);
    const other = await seedScope("EM5OTHER");
    const otherExaminerId = await seedUser(other.institutionId, "EXAM");
    const otherProject = await seedExaminedProject(other, otherExaminerId);
    const { material, documents } = makeServices();

    for (const role of [RoleCode.INSTITUTIONAL_ADMIN, RoleCode.PLATFORM_ADMIN, RoleCode.STUDENT, RoleCode.PROJECT_SUPERVISOR]) {
      const roleCmd = cmd(seed, seed.adminId, role);
      await expectCode(material.listProjects({ ...roleCmd, query: query() }), "OUT_OF_ASSIGNMENT_SCOPE");
      await expectCode(
        material.getPackage({ ...roleCmd, projectId: examined.projectId }),
        "OUT_OF_ASSIGNMENT_SCOPE",
      );
    }
    // IA download denied by relationship; PA by tenant guard.
    await expectCode(
      documents.authorizeDownload({
        ...cmd(seed, seed.adminId, RoleCode.INSTITUTIONAL_ADMIN),
        storageObjectId: examined.finalObjectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      documents.authorizeDownload({
        ...cmd(seed, seed.adminId, RoleCode.PLATFORM_ADMIN),
        storageObjectId: examined.finalObjectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Coordinator still metadata-only on the final document.
    await expectCode(
      documents.authorizeDownload({
        ...cmd(seed, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, seed.appointmentId),
        storageObjectId: examined.finalObjectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Assigned supervisor download unchanged (valid path).
    const supervisorDownload = await documents.authorizeDownload({
      ...cmd(seed, examined.supervisorId, RoleCode.PROJECT_SUPERVISOR),
      storageObjectId: examined.finalObjectId,
    });
    expect(supervisorDownload.storageObject.id).toBe(examined.finalObjectId);

    // Cross-tenant project/object ids are indistinguishable 404s.
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    await expectCode(
      material.getPackage({ ...examinerCmd, projectId: otherProject.projectId }),
      "RESOURCE_NOT_FOUND",
    );
    await expectCode(
      documents.authorizeDownload({ ...examinerCmd, storageObjectId: otherProject.finalObjectId }),
      "RESOURCE_NOT_FOUND",
    );
    await expectCode(
      material.getPackage({ ...examinerCmd, projectId: seed.programmeId }),
      "RESOURCE_NOT_FOUND",
    );
  });
});
