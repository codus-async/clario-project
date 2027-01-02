import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  AcademicOutcome,
  ConsolidationMethod,
  RoundingMode,
  examinerAssessmentDtoSchema,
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
import type { UpdateAssessmentStructureBody } from "../../../modules/workspace/assessment-structure.schemas.js";
import type { WorkspaceDependencies } from "../../../modules/workspace/document.service.js";
import { ExaminerAssessmentService } from "../../../modules/workspace/examiner-assessment.service.js";
import type {
  SaveExaminerAssessmentDraftBody,
  SubmitExaminerAssessmentBody,
} from "../../../modules/workspace/examiner-assessment.schemas.js";

/**
 * Slice 6 Step 4 examiner assessment (F-52–F-55): draft autosave
 * before/after defence (FR-185, decision 11), exact ten-thousandth
 * totals (FR-184/FR-186), completeness + feedback gates (FR-187),
 * edit reason + revision (FR-189), post-approval re-approval flip
 * (FR-190/BR-NEW-03), publication lock (FR-191/BR-21), structure
 * locking incl. unconfigured defaults (FR-177) and draft
 * invalidation (decision 3), blindness (BR-17), access denials
 * (SEC-13), CLOSED carve-out (decision 20), archived programme,
 * audit/outbox content rules, concurrent-submit exactly-one.
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const FEEDBACK = "Well-structured dissertation and a strong live defence.";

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

const criterion = (id: string, title: string, max: string, order = 1) => ({
  criterion_id: id,
  title,
  description: null,
  max_marks: max,
  sequence_order: order,
});

/** 30/40/30 with two document (20+20) and two defence (15+15) criteria. */
async function seedStructure(seed: Seed): Promise<void> {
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
      JSON.stringify([criterion("supervisor-secret", "Secret supervisor criterion", "30.0000")]),
      JSON.stringify([
        criterion("doc-content", "Document content", "20.0000", 1),
        criterion("doc-presentation", "Document presentation", "20.0000", 2),
      ]),
      JSON.stringify([
        criterion("def-presentation", "Defence presentation", "15.0000", 1),
        criterion("def-qa", "Defence Q and A", "15.0000", 2),
      ]),
      JSON.stringify([
        { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: AcademicOutcome.FAIL },
        { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: AcademicOutcome.PASS },
      ]),
      seed.coordinatorId,
    ],
  );
}

interface ExaminedProject {
  projectId: string;
  studentId: string;
  supervisorId: string;
  examinerId: string;
  appointmentId: string;
  finalVersionId: string | null;
}

async function seedProject(
  seed: Seed,
  examinerId: string,
  options: {
    defenceStatus?: string;
    approvedFinal?: boolean;
    withSecrets?: boolean;
  } = {},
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

  const milestone = await sql.query<{ id: string }>(
    `INSERT INTO programme_milestones
       (institution_id, programme_id, academic_session_id, sequence_number,
        title, milestone_type, description_and_requirements,
        permitted_extensions, programme_deadline_utc, created_by_coordinator_id)
     VALUES ($1,$2,$3,1,'Final Submission','FINAL_SUBMISSION','Requirements.',
             $4,'2027-05-01T22:59:00Z',$5) RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId, ["pdf"], seed.coordinatorId],
  );
  const milestoneId = firstRow(milestone.rows).id;
  const state = await sql.query<{ id: string }>(
    `INSERT INTO project_milestone_states
       (institution_id, project_id, milestone_id, sequence_number,
        progress_state, effective_deadline_utc, is_overdue, latest_version_number)
     VALUES ($1,$2,$3,1,'APPROVED','2027-05-01T22:59:00Z',FALSE,1) RETURNING id`,
    [seed.institutionId, projectId, milestoneId],
  );
  const stateId = firstRow(state.rows).id;
  const object = await sql.query<{ id: string }>(
    `INSERT INTO storage_objects
       (institution_id, project_id, uploaded_by_user_id, document_category,
        storage_bucket, storage_object_key, sanitized_file_name,
        validated_extension, validated_mime_type, file_size_bytes,
        sha256_checksum, malware_scan_status, encryption_key_ref,
        upload_idempotency_token, is_immutable_formal_version)
     VALUES ($1,$2,$3,'FINAL_PROJECT_SUBMISSION','clario-local',$4,
             'final-dissertation.pdf','pdf','application/pdf',1024,$5,
             'CLEAN','local-filesystem-dev-only',$6,TRUE) RETURNING id`,
    [seed.institutionId, projectId, studentId, `${seed.institutionId}/${projectId}/${uniq("obj")}.pdf`, "a".repeat(64), uniq("token-")],
  );
  const approvedFinal = options.approvedFinal ?? true;
  const version = await sql.query<{ id: string }>(
    `INSERT INTO submission_versions
       (institution_id, project_id, milestone_id, project_milestone_state_id,
        version_number, storage_object_id, submitted_by_user_id,
        effective_deadline_at_receipt, is_late, late_duration_minutes,
        late_duration_days_ceil, review_decision, idempotency_upload_token)
     VALUES ($1,$2,$3,$4,1,$5,$6,'2027-05-01T22:59:00Z',TRUE,2880,2,$7,$8)
     RETURNING id`,
    [seed.institutionId, projectId, milestoneId, stateId, firstRow(object.rows).id, studentId, approvedFinal ? "APPROVED" : "PENDING", uniq("version-token-")],
  );
  const finalVersionId = firstRow(version.rows).id;
  if (approvedFinal) {
    await sql.query(
      `UPDATE project_milestone_states SET approved_version_id = $1, approved_at = NOW() WHERE id = $2`,
      [finalVersionId, stateId],
    );
  }

  if (options.withSecrets ?? true) {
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
    const coExaminerId = await seedUser(seed.institutionId, "COEXAM");
    const coAppointment = await sql.query<{ id: string }>(
      `INSERT INTO examiner_appointments
         (institution_id, programme_id, academic_session_id, project_id,
          examiner_user_id, status, appointed_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6) RETURNING id`,
      [seed.institutionId, seed.programmeId, seed.sessionId, projectId, coExaminerId, seed.coordinatorId],
    );
    await sql.query(
      `INSERT INTO examiner_assessments
         (institution_id, project_id, examiner_appointment_id, examiner_user_id,
          document_subtotal_score, defence_subtotal_score, examiner_total_score,
          formal_examination_feedback, status, submitted_at)
       VALUES ($1,$2,$3,$4,'36.4321','25.0000','61.4321',
               'secret co-examiner feedback','SUBMITTED',NOW())`,
      [seed.institutionId, projectId, firstRow(coAppointment.rows).id, coExaminerId],
    );
  }

  await sql.query(
    `INSERT INTO defence_schedules
       (institution_id, programme_id, academic_session_id, project_id,
        defence_date, start_time_utc, end_time_utc, venue_location,
        status, scheduled_by_coordinator_id)
     VALUES ($1,$2,$3,$4,'2027-05-20','2027-05-20T09:00:00Z',
             '2027-05-20T09:45:00Z','Engineering Lecture Theatre 2',$5,$6)`,
    [seed.institutionId, seed.programmeId, seed.sessionId, projectId, options.defenceStatus ?? "SCHEDULED", seed.coordinatorId],
  );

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
       (institution_id, project_id, examiner_appointment_id, examiner_user_id, status)
     VALUES ($1,$2,$3,$4,'PENDING')`,
    [seed.institutionId, projectId, appointmentId, examinerId],
  );
  return {
    projectId,
    studentId,
    supervisorId,
    examinerId,
    appointmentId,
    finalVersionId: approvedFinal ? finalVersionId : null,
  };
}

function makeServices() {
  const deps: WorkspaceDependencies = {
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    storage: new LocalFsStorageAdapter({
      root: "/tmp/clario-examiner-assessment-test",
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    }),
    malwareScanner: new BypassMalwareScanner(),
  };
  const assessmentStructureService = new AssessmentStructureService({ dependencies: deps });
  return {
    structure: assessmentStructureService,
    assessment: new ExaminerAssessmentService({ dependencies: deps, assessmentStructureService }),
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
  "supervisor-secret",
  "penalty",
];

function expectBlind(wire: unknown) {
  const text = JSON.stringify(wire).toLowerCase();
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret.toLowerCase());
  }
}

function draftBody(
  overrides: Partial<SaveExaminerAssessmentDraftBody> = {},
): SaveExaminerAssessmentDraftBody {
  return {
    document_criterion_scores: [
      { criterion_id: "doc-content", awarded_score: "17.1234", comment: null },
      { criterion_id: "doc-presentation", awarded_score: "16.1266", comment: "Clear structure." },
    ],
    ...overrides,
  };
}

function submitBody(
  overrides: Partial<SubmitExaminerAssessmentBody> = {},
): SubmitExaminerAssessmentBody {
  return {
    document_criterion_scores: [
      { criterion_id: "doc-content", awarded_score: "17.1234", comment: null },
      { criterion_id: "doc-presentation", awarded_score: "16.1266", comment: null },
    ],
    defence_criterion_scores: [
      { criterion_id: "def-presentation", awarded_score: "12.5000", comment: null },
      { criterion_id: "def-qa", awarded_score: "12.0000", comment: null },
    ],
    formal_examination_feedback: FEEDBACK,
    edit_reason: null,
    ...overrides,
  };
}

function structureBody(
  overrides: Partial<UpdateAssessmentStructureBody> = {},
): UpdateAssessmentStructureBody {
  return {
    total_max_marks: "100.0000",
    supervisor_max_marks: "30.0000",
    examiner_document_max_marks: "40.0000",
    examiner_defence_max_marks: "30.0000",
    pass_mark_threshold: "45.0000",
    examiner_consolidation_method: ConsolidationMethod.ARITHMETIC_MEAN,
    final_rounding_mode: RoundingMode.ROUND_HALF_UP_2DP,
    supervisor_criteria: [criterion("supervisor-performance", "Supervisor performance", "30.0000")],
    examiner_document_criteria: [
      criterion("doc-content", "Document content", "20.0000", 1),
      criterion("doc-presentation", "Document presentation", "20.0000", 2),
    ],
    examiner_defence_criteria: [
      criterion("def-presentation", "Defence presentation", "15.0000", 1),
      criterion("def-qa", "Defence Q and A", "15.0000", 2),
    ],
    grade_scale_bands: [
      { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: AcademicOutcome.FAIL },
      { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: AcademicOutcome.PASS },
    ],
    supervisor_assessment_due_utc: null,
    ...overrides,
  } as UpdateAssessmentStructureBody;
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

describe("examiner assessment (F-52–F-55)", () => {
  it("AC-F54-01/F55-01: draft before defence, submit after, exact totals, pin, lock, audit/outbox clean, blind", async () => {
    const seed = await seedScope("EA1");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId);
    const { assessment } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);

    // Document draft before defence (FR-185): exact subtotal.
    const draft = await assessment.saveDraft({
      ...examinerCmd,
      projectId: examined.projectId,
      body: draftBody(),
    });
    expect(examinerAssessmentDtoSchema.parse(draft)).toEqual(draft);
    expect(draft.status).toBe("DRAFT");
    expect(draft.document_subtotal_score).toBe("33.2500");
    expect(draft.defence_subtotal_score).toBe("0.0000");
    expect(draft.examiner_total_score).toBe("33.2500");
    expect(draft.examiner_max_marks).toBe("70.0000");
    expect(draft.evaluated_final_submission_version_id).toBe(examined.finalVersionId);
    expectBlind(draft);

    // Defence scores before COMPLETED are blocked (decision 11).
    await expectCode(
      assessment.saveDraft({
        ...examinerCmd,
        projectId: examined.projectId,
        body: {
          defence_criterion_scores: [
            { criterion_id: "def-presentation", awarded_score: "12.5000", comment: null },
          ],
        },
      }),
      "ASSESSMENT_STATE_CONFLICT",
    );
    await expectCode(
      assessment.submit({ ...examinerCmd, projectId: examined.projectId, body: submitBody() }),
      "ASSESSMENT_STATE_CONFLICT",
    );

    await sql.query(
      `UPDATE defence_schedules SET status = 'COMPLETED' WHERE project_id = $1`,
      [examined.projectId],
    );
    const submitted = await assessment.submit({
      ...examinerCmd,
      projectId: examined.projectId,
      body: submitBody(),
    });
    expect(examinerAssessmentDtoSchema.parse(submitted)).toEqual(submitted);
    expect(submitted.status).toBe("SUBMITTED");
    expect(submitted.document_subtotal_score).toBe("33.2500");
    expect(submitted.defence_subtotal_score).toBe("24.5000");
    expect(submitted.examiner_total_score).toBe("57.7500");
    expect(submitted.revision_number).toBe(1);
    expect(submitted.submitted_at).not.toBeNull();
    expectBlind(submitted);

    // FR-177: structure locked + materialised.
    const structure = await sql.query<{ is_locked: boolean }>(
      `SELECT is_locked FROM assessment_structures WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(firstRow(structure.rows).is_locked).toBe(true);

    // Audit: IDs/scores/status only, never feedback/comment text.
    const audits = await sql.query<{ action_code: string; previous_state_jsonb: unknown; resulting_state_jsonb: unknown }>(
      `SELECT action_code, previous_state_jsonb, resulting_state_jsonb
         FROM audit_logs WHERE institution_id = $1 AND project_id = $2
        ORDER BY sequence_num`,
      [seed.institutionId, examined.projectId],
    );
    // Step 6: the completing submission auto-consolidates (FR-202).
    expect(audits.rows.map((r) => r.action_code)).toEqual([
      "EXAMINER_ASSESSMENT_DRAFT_SAVED",
      "RESULT_CONSOLIDATED",
      "EXAMINER_ASSESSMENT_SUBMITTED",
    ]);
    const auditText = JSON.stringify(audits.rows);
    expect(auditText).toContain("57.7500");
    expect(auditText).not.toContain(FEEDBACK);
    expect(auditText).not.toContain("Clear structure");

    // Outbox: coordinator only, summary + deep link, no scores/feedback.
    const outbox = await sql.query<{ event_type: string; payload_jsonb: Record<string, unknown> }>(
      `SELECT event_type, payload_jsonb FROM transactional_outbox_events
        WHERE institution_id = $1`,
      [seed.institutionId],
    );
    // Submitted + Step 6 auto-consolidation notifications.
    expect(outbox.rows).toHaveLength(2);
    const examinerEvent = outbox.rows.find(
      (r) => r.event_type === "EXAMINER_ASSESSMENT_NOTIFICATION",
    );
    expect(examinerEvent).toBeDefined();
    const payload = examinerEvent?.payload_jsonb as Record<string, unknown>;
    expect(payload["action"]).toBe("SUBMITTED");
    expect(payload["deep_link_path"]).toBe(`/coordinator/projects/${examined.projectId}`);
    const payloadText = JSON.stringify(payload);
    expect(payloadText).not.toContain("57.7500");
    expect(payloadText).not.toContain(FEEDBACK);
  });

  it("validation gates: over-max, unknown criterion, incomplete, edit_reason rules, draft-after-submit", async () => {
    const seed = await seedScope("EA2");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, { defenceStatus: "COMPLETED" });
    const { assessment } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    const projectId = examined.projectId;

    await expectCode(
      assessment.saveDraft({
        ...examinerCmd, projectId,
        body: { document_criterion_scores: [{ criterion_id: "doc-content", awarded_score: "20.0001", comment: null }] },
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      assessment.saveDraft({
        ...examinerCmd, projectId,
        body: { document_criterion_scores: [{ criterion_id: "nope", awarded_score: "1.0000", comment: null }] },
      }),
      "VALIDATION_ERROR",
    );
    // Defence criterion in the document component is unknown there.
    await expectCode(
      assessment.saveDraft({
        ...examinerCmd, projectId,
        body: { document_criterion_scores: [{ criterion_id: "def-qa", awarded_score: "1.0000", comment: null }] },
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      assessment.submit({
        ...examinerCmd, projectId,
        body: submitBody({ defence_criterion_scores: [{ criterion_id: "def-qa", awarded_score: "1.0000", comment: null }] }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      assessment.submit({
        ...examinerCmd, projectId,
        body: submitBody({ edit_reason: "Not an edit yet, really." }),
      }),
      "VALIDATION_ERROR",
    );

    await assessment.submit({ ...examinerCmd, projectId, body: submitBody() });

    await expectCode(
      assessment.saveDraft({ ...examinerCmd, projectId, body: draftBody() }),
      "ASSESSMENT_STATE_CONFLICT",
    );
    await expectCode(
      assessment.submit({ ...examinerCmd, projectId, body: submitBody() }),
      "VALIDATION_ERROR",
    );

    const edited = await assessment.submit({
      ...examinerCmd, projectId,
      body: submitBody({
        defence_criterion_scores: [
          { criterion_id: "def-presentation", awarded_score: "13.5000", comment: null },
          { criterion_id: "def-qa", awarded_score: "12.0000", comment: null },
        ],
        edit_reason: "Corrected transcription error on presentation.",
      }),
    });
    expect(edited.status).toBe("SUBMITTED");
    expect(edited.revision_number).toBe(2);
    expect(edited.defence_subtotal_score).toBe("25.5000");
    expect(edited.examiner_total_score).toBe("58.7500");
    expect(edited.edit_reason).toBe("Corrected transcription error on presentation.");
    expect(edited.last_edited_at).not.toBeNull();
    expectBlind(edited);
  });

  it("AC-F55-02/03: post-approval edit flips re-approval; publication locks (BR-21)", async () => {
    const seed = await seedScope("EA3");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, { defenceStatus: "COMPLETED" });
    const { assessment } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    const projectId = examined.projectId;

    await assessment.submit({ ...examinerCmd, projectId, body: submitBody() });
    await sql.query(
      `UPDATE projects SET result_approval_status = 'APPROVED_READY_FOR_PUBLICATION',
              lifecycle_status = 'RESULTS_APPROVED' WHERE id = $1`,
      [projectId],
    );
    const edited = await assessment.submit({
      ...examinerCmd, projectId,
      body: submitBody({ edit_reason: "Corrected transcription error on Q and A." }),
    });
    expect(edited.result_approval_status).toBe("PENDING_COORDINATOR_REAPPROVAL");
    expect(edited.revision_number).toBe(2);
    const project = await sql.query<{ result_approval_status: string }>(
      `SELECT result_approval_status FROM projects WHERE id = $1`,
      [projectId],
    );
    expect(firstRow(project.rows).result_approval_status).toBe("PENDING_COORDINATOR_REAPPROVAL");
    const outbox = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE institution_id = $1 ORDER BY created_at`,
      [seed.institutionId],
    );
    // Step 6: auto-consolidation notifies coordinators first.
    expect(outbox.rows.map((r) => r.payload_jsonb["action"])).toEqual([
      "CONSOLIDATED",
      "SUBMITTED",
      "REAPPROVAL_REQUIRED",
    ]);

    await sql.query(
      `UPDATE projects SET result_approval_status = 'PUBLISHED',
              lifecycle_status = 'RESULTS_PUBLISHED', published_at = NOW()
        WHERE id = $1`,
      [projectId],
    );
    await sql.query(
      `UPDATE examiner_assessments SET status = 'PUBLISHED_LOCKED'
        WHERE examiner_appointment_id = $1`,
      [examined.appointmentId],
    );
    await expectCode(
      assessment.submit({
        ...examinerCmd, projectId,
        body: submitBody({ edit_reason: "Trying to edit after publication." }),
      }),
      "BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION",
    );
    await expectCode(
      assessment.saveDraft({ ...examinerCmd, projectId, body: draftBody() }),
      "BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION",
    );
  });

  it("access: unassigned/removed/IA/student 403, cross-tenant 404", async () => {
    const seed = await seedScope("EA4");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, { defenceStatus: "COMPLETED" });
    const { assessment } = makeServices();
    const projectId = examined.projectId;

    const strangerId = await seedUser(seed.institutionId, "EXAM");
    await expectCode(
      assessment.saveDraft({ ...cmd(seed, strangerId, RoleCode.PROJECT_EXAMINER), projectId, body: draftBody() }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      assessment.saveDraft({ ...cmd(seed, seed.adminId, RoleCode.INSTITUTIONAL_ADMIN), projectId, body: draftBody() }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      assessment.saveDraft({ ...cmd(seed, examined.studentId, RoleCode.STUDENT), projectId, body: draftBody() }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      assessment.saveDraft({ ...cmd(seed, examined.supervisorId, RoleCode.PROJECT_SUPERVISOR), projectId, body: draftBody() }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );

    const otherSeed = await seedScope("EA4B");
    const otherExaminerId = await seedUser(otherSeed.institutionId, "EXAM");
    await expectCode(
      assessment.saveDraft({ ...cmd(otherSeed, otherExaminerId, RoleCode.PROJECT_EXAMINER), projectId, body: draftBody() }),
      "RESOURCE_NOT_FOUND",
    );

    await sql.query(
      `UPDATE examiner_appointments SET status = 'REMOVED', removed_at = NOW(),
              removal_reason = 'Removed for test purposes.'
        WHERE id = $1`,
      [examined.appointmentId],
    );
    await expectCode(
      assessment.saveDraft({ ...cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER), projectId, body: draftBody() }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
  });

  it("no approved final version: document scores blocked, feedback draft ok", async () => {
    const seed = await seedScope("EA5");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, {
      defenceStatus: "COMPLETED",
      approvedFinal: false,
    });
    const { assessment } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    await expectCode(
      assessment.saveDraft({ ...examinerCmd, projectId: examined.projectId, body: draftBody() }),
      "ASSESSMENT_STATE_CONFLICT",
    );
    const draft = await assessment.saveDraft({
      ...examinerCmd,
      projectId: examined.projectId,
      body: { formal_examination_feedback: "Awaiting approved final." },
    });
    expect(draft.status).toBe("DRAFT");
    expect(draft.evaluated_final_submission_version_id).toBeNull();
  });

  it("decision 3/FR-177: criteria change invalidates draft; submit locks structure", async () => {
    const seed = await seedScope("EA6");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, {
      defenceStatus: "COMPLETED",
      withSecrets: false,
    });
    const { assessment, structure } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    const coordinatorCmd = cmd(seed, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, seed.appointmentId);

    await assessment.saveDraft({
      ...examinerCmd,
      projectId: examined.projectId,
      body: draftBody({ formal_examination_feedback: "Draft feedback kept." }),
    });

    // Rename a document criterion: document component invalidated,
    // feedback survives, status stays DRAFT.
    await structure.updateStructure({
      ...coordinatorCmd,
      body: structureBody({
        examiner_document_criteria: [
          criterion("doc-content-v2", "Document content", "20.0000", 1),
          criterion("doc-presentation", "Document presentation", "20.0000", 2),
        ],
      }),
    });
    const row = await sql.query<{
      status: string;
      document_criterion_scores_jsonb: unknown[];
      document_subtotal_score: string;
      examiner_total_score: string;
      formal_examination_feedback: string | null;
      evaluated_final_submission_version_id: string | null;
    }>(
      `SELECT status, document_criterion_scores_jsonb, document_subtotal_score,
              examiner_total_score, formal_examination_feedback,
              evaluated_final_submission_version_id
         FROM examiner_assessments WHERE examiner_appointment_id = $1`,
      [examined.appointmentId],
    );
    const invalidated = firstRow(row.rows);
    expect(invalidated.status).toBe("DRAFT");
    expect(invalidated.document_criterion_scores_jsonb).toEqual([]);
    expect(invalidated.document_subtotal_score).toBe("0.0000");
    expect(invalidated.examiner_total_score).toBe("0.0000");
    expect(invalidated.formal_examination_feedback).toBe("Draft feedback kept.");
    expect(invalidated.evaluated_final_submission_version_id).toBeNull();

    // Re-score against the new criteria and submit: structure locks.
    await assessment.submit({
      ...examinerCmd,
      projectId: examined.projectId,
      body: submitBody({
        document_criterion_scores: [
          { criterion_id: "doc-content-v2", awarded_score: "17.1234", comment: null },
          { criterion_id: "doc-presentation", awarded_score: "16.1266", comment: null },
        ],
      }),
    });
    await expectCode(
      structure.updateStructure({
        ...coordinatorCmd,
        body: structureBody({ pass_mark_threshold: "50.0000" }),
      }),
      "ASSESSMENT_STRUCTURE_LOCKED",
    );
  });

  it("unconfigured defaults: submit locks them; differing PUT rejected, identical PUT creates locked row", async () => {
    const seed = await seedScope("EA7");
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, {
      defenceStatus: "COMPLETED",
      withSecrets: false,
    });
    const { assessment, structure } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);
    const coordinatorCmd = cmd(seed, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, seed.appointmentId);

    const submitted = await assessment.submit({
      ...examinerCmd,
      projectId: examined.projectId,
      body: {
        document_criterion_scores: [
          { criterion_id: "examiner-document", awarded_score: "33.2500", comment: null },
        ],
        defence_criterion_scores: [
          { criterion_id: "examiner-defence", awarded_score: "24.5000", comment: null },
        ],
        formal_examination_feedback: FEEDBACK,
        edit_reason: null,
      },
    });
    expect(submitted.examiner_total_score).toBe("57.7500");

    await expectCode(
      structure.updateStructure({ ...coordinatorCmd, body: structureBody() }),
      "ASSESSMENT_STRUCTURE_LOCKED",
    );

    const defaultsBody = structureBody({
      supervisor_criteria: [criterion("supervisor-performance", "Supervisor performance", "30.0000")],
      examiner_document_criteria: [
        criterion("examiner-document", "Examiner document assessment", "40.0000"),
      ],
      examiner_defence_criteria: [
        criterion("examiner-defence", "Examiner defence assessment", "30.0000"),
      ],
      grade_scale_bands: [
        { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: AcademicOutcome.FAIL },
        { letter_grade: "D", min_score: "45.0000", max_score: "50.0000", outcome: AcademicOutcome.PASS },
        { letter_grade: "C", min_score: "50.0000", max_score: "60.0000", outcome: AcademicOutcome.PASS },
        { letter_grade: "B", min_score: "60.0000", max_score: "70.0000", outcome: AcademicOutcome.PASS },
        { letter_grade: "A", min_score: "70.0000", max_score: "100.0000", outcome: AcademicOutcome.PASS },
      ],
    });
    const created = await structure.updateStructure({ ...coordinatorCmd, body: defaultsBody });
    expect(created.is_configured).toBe(true);
    expect(created.is_locked).toBe(true);
  });

  it("decision 20: CLOSED session writable; archived programme 409", async () => {
    const seed = await seedScope("EA8");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, { defenceStatus: "COMPLETED" });
    const { assessment } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);

    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED', closed_at = NOW(),
              closed_by_user_id = $1 WHERE id = $2`,
      [seed.adminId, seed.sessionId],
    );
    const submitted = await assessment.submit({
      ...examinerCmd,
      projectId: examined.projectId,
      body: submitBody(),
    });
    expect(submitted.status).toBe("SUBMITTED");

    await sql.query(`UPDATE programmes SET status = 'ARCHIVED' WHERE id = $1`, [seed.programmeId]);
    await expectCode(
      assessment.submit({
        ...examinerCmd,
        projectId: examined.projectId,
        body: submitBody({ edit_reason: "Edit under archived programme." }),
      }),
      "PROGRAMME_ARCHIVED",
    );
  });

  it("concurrent first submits: exactly one wins, loser must supply edit_reason", async () => {
    const seed = await seedScope("EA9");
    await seedStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const examined = await seedProject(seed, examinerId, { defenceStatus: "COMPLETED" });
    const { assessment } = makeServices();
    const examinerCmd = cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER);

    const results = await Promise.allSettled([
      assessment.submit({ ...examinerCmd, projectId: examined.projectId, body: submitBody() }),
      assessment.submit({ ...examinerCmd, projectId: examined.projectId, body: submitBody() }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as AppError;
    expect(reason.code).toBe("VALIDATION_ERROR");

    const row = await sql.query<{ status: string; revision_number: number }>(
      `SELECT status, revision_number FROM examiner_assessments
        WHERE examiner_appointment_id = $1`,
      [examined.appointmentId],
    );
    expect(firstRow(row.rows).status).toBe("SUBMITTED");
    expect(firstRow(row.rows).revision_number).toBe(1);
    const outbox = await sql.query(
      `SELECT id FROM transactional_outbox_events WHERE institution_id = $1`,
      [seed.institutionId],
    );
    // Submitted + Step 6 auto-consolidation notifications.
    expect(outbox.rows).toHaveLength(2);
  });
});
