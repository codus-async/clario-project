import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  AcademicOutcome,
  ConsolidationMethod,
  RoundingMode,
  supervisorAssessmentDtoSchema,
  supervisorAssessmentsDtoSchema,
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
import { SupervisorAssessmentService } from "../../../modules/workspace/supervisor-assessment.service.js";
import type {
  SaveSupervisorAssessmentDraftBody,
  SubmitSupervisorAssessmentBody,
} from "../../../modules/workspace/supervisor-assessment.schemas.js";

/**
 * Slice 6 Step 5 supervisor performance assessment (F-56/F-39):
 * per-student sheets for individual + group projects (FR-129–
 * FR-132/FR-194, AC-F39-01), exact ten-thousandth totals,
 * completeness + feedback gates (FR-196), edit reason + revision
 * (FR-197), reassignment inheritance + former-supervisor denial
 * (decision 14), post-approval re-approval flip (BR-NEW-03),
 * publication lock (BR-21), structure locking + supervisor-draft
 * invalidation (decision 3/FR-177), blindness (FR-195/BR-17,
 * AC-F56-02), access denials (SEC-12), overdue flag without a
 * hard block (FR-198/OD-07), CLOSED carve-out (decision 20),
 * archived programme, audit/outbox content rules,
 * concurrent-submit exactly-one.
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario-test-password";
const POSTGRES_DB = "clario";
const FEEDBACK = "Consistent engagement and strong independent progress.";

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

/** 30 supervisor (20 performance + 10 interaction) / 40 / 30. */
async function seedStructure(
  seed: Seed,
  options: { dueUtc?: string | null } = {},
): Promise<void> {
  await sql.query(
    `INSERT INTO assessment_structures
       (institution_id, programme_id, academic_session_id,
        supervisor_criteria_jsonb, examiner_document_criteria_jsonb,
        examiner_defence_criteria_jsonb, grade_scale_bands_jsonb,
        supervisor_assessment_due_utc, updated_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      JSON.stringify([
        criterion("performance", "Performance", "20.0000", 1),
        criterion("interaction", "Supervision interaction", "10.0000", 2),
      ]),
      JSON.stringify([
        criterion("examiner-secret-doc", "Secret examiner criterion", "40.0000"),
      ]),
      JSON.stringify([criterion("defence", "Defence", "30.0000")]),
      JSON.stringify([
        { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: AcademicOutcome.FAIL },
        { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: AcademicOutcome.PASS },
      ]),
      options.dueUtc ?? null,
      seed.coordinatorId,
    ],
  );
}

interface SupervisedProject {
  projectId: string;
  studentIds: string[];
  supervisorId: string;
}

async function seedSupervisorHistory(
  seed: Seed,
  projectId: string,
  supervisorId: string,
  status: string,
): Promise<void> {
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
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [seed.institutionId, seed.programmeId, seed.sessionId, projectId, supervisorId, firstRow(record.rows).id, status, seed.coordinatorId],
  );
}

async function seedProject(
  seed: Seed,
  options: {
    groupSize?: number;
    lifecycle?: string;
    withExaminerSecret?: boolean;
  } = {},
): Promise<SupervisedProject> {
  const groupSize = options.groupSize ?? 1;
  const isGroup = groupSize > 1;
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, lifecycle_status)
     VALUES ($1,$2,$3,$4,'Approved topic title',$5)
     RETURNING id`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      isGroup ? "GROUP" : "INDIVIDUAL",
      options.lifecycle ?? "UNDER_EXAMINATION",
    ],
  );
  const projectId = firstRow(project.rows).id;

  let groupId: string | null = null;
  if (isGroup) {
    const group = await sql.query<{ id: string }>(
      `INSERT INTO project_groups
         (institution_id, programme_id, academic_session_id, project_id,
          group_code, created_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [seed.institutionId, seed.programmeId, seed.sessionId, projectId, `GRP-${uniq("G")}`, seed.coordinatorId],
    );
    groupId = firstRow(group.rows).id;
  }

  const studentIds: string[] = [];
  for (let i = 0; i < groupSize; i += 1) {
    const studentId = await seedUser(seed.institutionId, "STUD");
    studentIds.push(studentId);
    const registration = await sql.query<{ id: string }>(
      `INSERT INTO student_project_registrations
         (institution_id, programme_id, academic_session_id, student_user_id,
          matriculation_number, cohort_status, arrangement_type, project_id,
          group_id, registered_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,'ALLOCATED',$6,$7,$8,$9) RETURNING id`,
      [
        seed.institutionId,
        seed.programmeId,
        seed.sessionId,
        studentId,
        `${uniq("MAT")}/00${String(i + 1)}`,
        isGroup ? "GROUP" : "INDIVIDUAL",
        projectId,
        groupId,
        seed.coordinatorId,
      ],
    );
    if (isGroup && groupId !== null) {
      await sql.query(
        `INSERT INTO project_group_members
           (institution_id, group_id, project_id, student_registration_id,
            student_user_id, is_designated_submitter, member_status,
            designated_by_coordinator_id)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7)`,
        [seed.institutionId, groupId, projectId, firstRow(registration.rows).id, studentId, i === 0, seed.coordinatorId],
      );
    }
  }

  const supervisorId = await seedUser(seed.institutionId, "SUPER");
  await seedSupervisorHistory(seed, projectId, supervisorId, "ACTIVE");

  if (options.withExaminerSecret ?? true) {
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const appointment = await sql.query<{ id: string }>(
      `INSERT INTO examiner_appointments
         (institution_id, programme_id, academic_session_id, project_id,
          examiner_user_id, status, appointed_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6) RETURNING id`,
      [seed.institutionId, seed.programmeId, seed.sessionId, projectId, examinerId, seed.coordinatorId],
    );
    await sql.query(
      `INSERT INTO examiner_assessments
         (institution_id, project_id, examiner_appointment_id, examiner_user_id,
          document_subtotal_score, defence_subtotal_score, examiner_total_score,
          formal_examination_feedback, status, submitted_at)
       VALUES ($1,$2,$3,$4,'36.4321','25.0000','61.4321',
               'secret examiner feedback','SUBMITTED',NOW())`,
      [seed.institutionId, projectId, firstRow(appointment.rows).id, examinerId],
    );
  }
  return { projectId, studentIds, supervisorId };
}

function makeServices() {
  const deps: WorkspaceDependencies = {
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    storage: new LocalFsStorageAdapter({
      root: "/tmp/clario-supervisor-assessment-test",
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    }),
    malwareScanner: new BypassMalwareScanner(),
  };
  const assessmentStructureService = new AssessmentStructureService({ dependencies: deps });
  return {
    structure: assessmentStructureService,
    assessment: new SupervisorAssessmentService({ dependencies: deps, assessmentStructureService }),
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
  "61.4321",
  "36.4321",
  "secret examiner",
  "examiner-secret-doc",
  "penalty",
];

function expectBlind(wire: unknown) {
  const text = JSON.stringify(wire).toLowerCase();
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret.toLowerCase());
  }
}

function draftBody(
  overrides: Partial<SaveSupervisorAssessmentDraftBody> = {},
): SaveSupervisorAssessmentDraftBody {
  return {
    criterion_scores: [
      { criterion_id: "performance", awarded_score: "17.1234", comment: null },
    ],
    ...overrides,
  };
}

function submitBody(
  overrides: Partial<SubmitSupervisorAssessmentBody> = {},
): SubmitSupervisorAssessmentBody {
  return {
    criterion_scores: [
      { criterion_id: "performance", awarded_score: "17.5000", comment: null },
      { criterion_id: "interaction", awarded_score: "8.5000", comment: null },
    ],
    qualitative_feedback: FEEDBACK,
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
    supervisor_criteria: [
      criterion("performance", "Performance", "20.0000", 1),
      criterion("interaction", "Supervision interaction", "10.0000", 2),
    ],
    examiner_document_criteria: [
      criterion("examiner-secret-doc", "Secret examiner criterion", "40.0000"),
    ],
    examiner_defence_criteria: [criterion("defence", "Defence", "30.0000")],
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

describe("supervisor assessment (F-56/F-39)", () => {
  it("AC-F56-01/02: individual sheet generated on read, draft, submit 26/30, lock, audit/outbox clean, blind", async () => {
    const seed = await seedScope("SA1");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);

    const initial = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(supervisorAssessmentsDtoSchema.parse(initial)).toEqual(initial);
    expect(initial.student_count).toBe(1);
    expect(initial.submitted_count).toBe(0);
    expect(initial.is_overdue).toBe(false);
    expect(initial.assessment_structure.supervisor_max_marks).toBe("30.0000");
    expect(initial.assessments[0]?.status).toBe("PENDING");
    expect(initial.assessments[0]?.assessment_id).toBeNull();
    expectBlind(initial);
    // GET is a read: no row materialised (FR-129 sheet on read).
    const rows = await sql.query(
      `SELECT id FROM supervisor_assessments WHERE project_id = $1`,
      [project.projectId],
    );
    expect(rows.rows).toHaveLength(0);

    const draft = await assessment.saveDraft({
      ...supervisorCmd,
      projectId: project.projectId,
      studentUserId: studentId,
      body: draftBody({ qualitative_feedback: "draft note" }),
    });
    expect(supervisorAssessmentDtoSchema.parse(draft)).toEqual(draft);
    expect(draft.status).toBe("DRAFT");
    expect(draft.supervisor_total_score).toBe("17.1234");
    expectBlind(draft);

    const submitted = await assessment.submit({
      ...supervisorCmd,
      projectId: project.projectId,
      studentUserId: studentId,
      body: submitBody(),
    });
    expect(submitted.status).toBe("SUBMITTED");
    expect(submitted.supervisor_total_score).toBe("26.0000");
    expect(submitted.revision_number).toBe(1);
    expect(submitted.submitted_at).not.toBeNull();
    expectBlind(submitted);

    // Structure locked by submission (FR-177).
    const structureRow = await sql.query<{ is_locked: boolean }>(
      `SELECT is_locked FROM assessment_structures WHERE programme_id = $1`,
      [seed.programmeId],
    );
    expect(firstRow(structureRow.rows).is_locked).toBe(true);

    // Audit: IDs/scores/status only, never feedback text.
    const audit = await sql.query<{ action_code: string; resulting_state_jsonb: unknown }>(
      `SELECT action_code, resulting_state_jsonb FROM audit_logs
       WHERE institution_id = $1 AND action_code LIKE 'SUPERVISOR_ASSESSMENT%'
       ORDER BY sequence_num`,
      [seed.institutionId],
    );
    expect(audit.rows.map((r) => r.action_code)).toEqual([
      "SUPERVISOR_ASSESSMENT_DRAFT_SAVED",
      "SUPERVISOR_ASSESSMENT_SUBMITTED",
    ]);
    expect(JSON.stringify(audit.rows)).not.toContain(FEEDBACK);
    expect(JSON.stringify(audit.rows)).not.toContain("draft note");

    // Outbox: coordinator summary + deep link, no scores/feedback.
    const outbox = await sql.query<{ event_type: string; payload_jsonb: unknown }>(
      `SELECT event_type, payload_jsonb FROM transactional_outbox_events
       WHERE institution_id = $1`,
      [seed.institutionId],
    );
    // Submitted + Step 6 auto-consolidation notifications.
    expect(outbox.rows).toHaveLength(2);
    const supervisorEvent = outbox.rows.find(
      (r) => r.event_type === "SUPERVISOR_ASSESSMENT_NOTIFICATION",
    );
    expect(supervisorEvent).toBeDefined();
    const payload = JSON.stringify(supervisorEvent?.payload_jsonb);
    expect(payload).not.toContain("26.0000");
    expect(payload).not.toContain(FEEDBACK);
    expect(payload).toContain(`/coordinator/projects/${project.projectId}`);
  });

  it("AC-F39-01: group project carries one distinct sheet per member", async () => {
    const seed = await seedScope("SA2");
    await seedStructure(seed);
    const project = await seedProject(seed, { groupSize: 3 });
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);

    const initial = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(initial.project_type).toBe("GROUP");
    expect(initial.student_count).toBe(3);
    expect(initial.assessments.every((a) => a.status === "PENDING")).toBe(true);
    expect(initial.assessments.filter((a) => a.is_designated_submitter)).toHaveLength(1);

    const totals = ["28.0000", "24.0000", "19.0000"];
    const splits: [string, string][] = [
      ["19.0000", "9.0000"],
      ["16.0000", "8.0000"],
      ["13.0000", "6.0000"],
    ];
    for (const [index, studentId] of project.studentIds.entries()) {
      const split = splits[index] as [string, string];
      const submitted = await assessment.submit({
        ...supervisorCmd,
        projectId: project.projectId,
        studentUserId: studentId,
        body: submitBody({
          criterion_scores: [
            { criterion_id: "performance", awarded_score: split[0], comment: null },
            { criterion_id: "interaction", awarded_score: split[1], comment: null },
          ],
          qualitative_feedback: `Individual feedback for member ${String(index + 1)} here.`,
        }),
      });
      expect(submitted.supervisor_total_score).toBe(totals[index]);
    }

    const after = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(after.submitted_count).toBe(3);
    expect(new Set(after.assessments.map((a) => a.assessment_id)).size).toBe(3);
    expect(
      after.assessments.map((a) => a.supervisor_total_score).sort(),
    ).toEqual(["19.0000", "24.0000", "28.0000"]);
    const rows = await sql.query(
      `SELECT id FROM supervisor_assessments WHERE project_id = $1`,
      [project.projectId],
    );
    expect(rows.rows).toHaveLength(3);
  });

  it("validation: unknown/over-max criterion, incomplete submit, edit-reason rules, draft closes after submit", async () => {
    const seed = await seedScope("SA3");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);
    const base = { ...supervisorCmd, projectId: project.projectId, studentUserId: studentId };

    await expectCode(
      assessment.saveDraft({
        ...base,
        body: draftBody({
          criterion_scores: [
            { criterion_id: "nope", awarded_score: "1.0000", comment: null },
          ],
        }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      assessment.saveDraft({
        ...base,
        body: draftBody({
          criterion_scores: [
            { criterion_id: "performance", awarded_score: "20.0001", comment: null },
          ],
        }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      assessment.submit({
        ...base,
        body: submitBody({
          criterion_scores: [
            { criterion_id: "performance", awarded_score: "17.5000", comment: null },
          ],
        }),
      }),
      "VALIDATION_ERROR",
    );
    await expectCode(
      assessment.submit({
        ...base,
        body: submitBody({ edit_reason: "Premature edit reason here." }),
      }),
      "VALIDATION_ERROR",
    );

    await assessment.submit({ ...base, body: submitBody() });
    await expectCode(
      assessment.saveDraft({ ...base, body: draftBody() }),
      "ASSESSMENT_STATE_CONFLICT",
    );
    await expectCode(
      assessment.submit({ ...base, body: submitBody() }),
      "VALIDATION_ERROR",
    );
    const edited = await assessment.submit({
      ...base,
      body: submitBody({
        criterion_scores: [
          { criterion_id: "performance", awarded_score: "18.0000", comment: null },
          { criterion_id: "interaction", awarded_score: "8.5000", comment: null },
        ],
        edit_reason: "Correcting a transcription error.",
      }),
    });
    expect(edited.supervisor_total_score).toBe("26.5000");
    expect(edited.revision_number).toBe(2);
    expect(edited.last_edited_at).not.toBeNull();
  });

  it("decision 14: reassignment — former supervisor denied, new supervisor inherits draft and submitted sheet", async () => {
    const seed = await seedScope("SA4");
    await seedStructure(seed);
    const project = await seedProject(seed, { groupSize: 2 });
    const { assessment } = makeServices();
    const formerCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const [studentA, studentB] = project.studentIds as [string, string];

    await assessment.saveDraft({
      ...formerCmd,
      projectId: project.projectId,
      studentUserId: studentA,
      body: draftBody({ qualitative_feedback: "inherited draft note" }),
    });
    await assessment.submit({
      ...formerCmd,
      projectId: project.projectId,
      studentUserId: studentB,
      body: submitBody(),
    });

    const newSupervisorId = await seedUser(seed.institutionId, "NEWSUP");
    await sql.query(
      `UPDATE project_supervision_history SET assignment_status = 'REASSIGNED_HISTORICAL'
       WHERE project_id = $1 AND supervisor_user_id = $2`,
      [project.projectId, project.supervisorId],
    );
    await seedSupervisorHistory(seed, project.projectId, newSupervisorId, "ACTIVE");
    const newCmd = cmd(seed, newSupervisorId, RoleCode.PROJECT_SUPERVISOR);

    await expectCode(
      assessment.getAssessments({ ...formerCmd, projectId: project.projectId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      assessment.saveDraft({
        ...formerCmd,
        projectId: project.projectId,
        studentUserId: studentA,
        body: draftBody(),
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );

    const inherited = await assessment.getAssessments({
      ...newCmd,
      projectId: project.projectId,
    });
    const sheetA = inherited.assessments.find((a) => a.student_user_id === studentA);
    const sheetB = inherited.assessments.find((a) => a.student_user_id === studentB);
    expect(sheetA?.status).toBe("DRAFT");
    expect(sheetA?.qualitative_feedback).toBe("inherited draft note");
    expect(sheetA?.supervisor_user_id).toBe(project.supervisorId);
    expect(sheetB?.status).toBe("SUBMITTED");

    // New supervisor completes the inherited draft and edits the
    // submitted sheet with a reason; scorer stamp moves to them.
    const completed = await assessment.submit({
      ...newCmd,
      projectId: project.projectId,
      studentUserId: studentA,
      body: submitBody(),
    });
    expect(completed.supervisor_user_id).toBe(newSupervisorId);
    const edited = await assessment.submit({
      ...newCmd,
      projectId: project.projectId,
      studentUserId: studentB,
      body: submitBody({ edit_reason: "Reassessed after handover review." }),
    });
    expect(edited.supervisor_user_id).toBe(newSupervisorId);
    expect(edited.revision_number).toBe(2);
  });

  it("access: IA/PA/student/examiner/coordinator denied, cross-tenant + off-roster 404", async () => {
    const seed = await seedScope("SA5");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const other = await seedScope("SA5B");
    const { assessment } = makeServices();
    const studentId = firstRow(project.studentIds);

    for (const role of [
      RoleCode.INSTITUTIONAL_ADMIN,
      RoleCode.PLATFORM_ADMIN,
      RoleCode.STUDENT,
      RoleCode.PROJECT_EXAMINER,
      RoleCode.PROJECT_COORDINATOR,
    ]) {
      const userId = await seedUser(seed.institutionId, "ROLE");
      await expectCode(
        assessment.getAssessments({
          ...cmd(seed, userId, role, seed.appointmentId),
          projectId: project.projectId,
        }),
        "OUT_OF_ASSIGNMENT_SCOPE",
      );
    }
    // Unassigned supervisor in-tenant: 403, not 404.
    const strangerId = await seedUser(seed.institutionId, "STRANGER");
    await expectCode(
      assessment.getAssessments({
        ...cmd(seed, strangerId, RoleCode.PROJECT_SUPERVISOR),
        projectId: project.projectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Cross-tenant project id: indistinguishable 404.
    const otherSupervisorId = await seedUser(other.institutionId, "SUPER");
    await expectCode(
      assessment.getAssessments({
        ...cmd(other, otherSupervisorId, RoleCode.PROJECT_SUPERVISOR),
        projectId: project.projectId,
      }),
      "RESOURCE_NOT_FOUND",
    );
    // Off-roster student on own project: 404.
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    await expectCode(
      assessment.saveDraft({
        ...supervisorCmd,
        projectId: project.projectId,
        studentUserId: strangerId,
        body: draftBody(),
      }),
      "RESOURCE_NOT_FOUND",
    );
    expect(studentId).toBeTruthy();
  });

  it("FR-197/BR-21: edit after approval flips re-approval; published locks writes, reads still served", async () => {
    const seed = await seedScope("SA6");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);
    const base = { ...supervisorCmd, projectId: project.projectId, studentUserId: studentId };

    await assessment.submit({ ...base, body: submitBody() });
    await sql.query(
      `UPDATE projects SET result_approval_status = 'APPROVED_READY_FOR_PUBLICATION',
         lifecycle_status = 'RESULTS_APPROVED' WHERE id = $1`,
      [project.projectId],
    );
    const edited = await assessment.submit({
      ...base,
      body: submitBody({ edit_reason: "Post-approval correction needed." }),
    });
    expect(edited.result_approval_status).toBe(
      "PENDING_COORDINATOR_REAPPROVAL",
    );
    const projectRow = await sql.query<{ result_approval_status: string }>(
      `SELECT result_approval_status FROM projects WHERE id = $1`,
      [project.projectId],
    );
    expect(firstRow(projectRow.rows).result_approval_status).toBe(
      "PENDING_COORDINATOR_REAPPROVAL",
    );
    const outbox = await sql.query<{ payload_jsonb: { action: string } }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
       WHERE institution_id = $1 ORDER BY created_at`,
      [seed.institutionId],
    );
    // Step 6: auto-consolidation notifies coordinators first.
    expect(outbox.rows.map((r) => r.payload_jsonb.action)).toEqual([
      "CONSOLIDATED",
      "SUBMITTED",
      "REAPPROVAL_REQUIRED",
    ]);

    await sql.query(
      `UPDATE projects SET result_approval_status = 'PUBLISHED',
         lifecycle_status = 'RESULTS_PUBLISHED', published_at = NOW()
       WHERE id = $1`,
      [project.projectId],
    );
    await sql.query(
      `UPDATE supervisor_assessments SET status = 'PUBLISHED_LOCKED'
       WHERE project_id = $1`,
      [project.projectId],
    );
    await expectCode(
      assessment.submit({
        ...base,
        body: submitBody({ edit_reason: "Too late to change this." }),
      }),
      "BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION",
    );
    await expectCode(
      assessment.saveDraft({ ...base, body: draftBody() }),
      "BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION",
    );
    const read = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(read.assessments[0]?.status).toBe("PUBLISHED_LOCKED");
  });

  it("decision 3: criteria change invalidates non-conforming supervisor draft, feedback survives", async () => {
    const seed = await seedScope("SA7");
    await seedStructure(seed);
    // No submitted examiner sheet: submission would lock the
    // structure (FR-177) before the criteria change.
    const project = await seedProject(seed, { withExaminerSecret: false });
    const { assessment, structure } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);

    await assessment.saveDraft({
      ...supervisorCmd,
      projectId: project.projectId,
      studentUserId: studentId,
      body: draftBody({ qualitative_feedback: "draft feedback kept" }),
    });
    // Rename the performance criterion: stored scores no longer conform.
    await structure.updateStructure({
      ...cmd(seed, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, seed.appointmentId),
      body: structureBody({
        supervisor_criteria: [
          criterion("engagement", "Engagement", "20.0000", 1),
          criterion("interaction", "Supervision interaction", "10.0000", 2),
        ],
      }),
    });
    const after = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(after.assessments[0]?.criterion_scores).toEqual([]);
    expect(after.assessments[0]?.supervisor_total_score).toBe("0.0000");
    expect(after.assessments[0]?.qualitative_feedback).toBe(
      "draft feedback kept",
    );
    expect(after.assessments[0]?.status).toBe("DRAFT");
  });

  it("FR-198/OD-07: past due date flags overdue but never blocks submit; unconfigured defaults work", async () => {
    const seed = await seedScope("SA8");
    await seedStructure(seed, { dueUtc: "2020-01-01T00:00:00.000Z" });
    const project = await seedProject(seed);
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);

    const initial = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(initial.is_overdue).toBe(true);
    expect(
      initial.assessment_structure.supervisor_assessment_due_utc,
    ).toBe("2020-01-01T00:00:00.000Z");
    const submitted = await assessment.submit({
      ...supervisorCmd,
      projectId: project.projectId,
      studentUserId: studentId,
      body: submitBody(),
    });
    expect(submitted.status).toBe("SUBMITTED");
    const after = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(after.is_overdue).toBe(false);

    // Unconfigured scope: approved defaults (30, one criterion).
    const seed2 = await seedScope("SA8B");
    const project2 = await seedProject(seed2, { withExaminerSecret: false });
    const cmd2 = cmd(seed2, project2.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const defaults = await assessment.getAssessments({
      ...cmd2,
      projectId: project2.projectId,
    });
    expect(defaults.assessment_structure.is_configured).toBe(false);
    expect(defaults.assessment_structure.supervisor_criteria).toHaveLength(1);
    const submittedDefault = await assessment.submit({
      ...cmd2,
      projectId: project2.projectId,
      studentUserId: firstRow(project2.studentIds),
      body: submitBody({
        criterion_scores: [
          {
            criterion_id: "supervisor-performance",
            awarded_score: "27.1234",
            comment: null,
          },
        ],
      }),
    });
    expect(submittedDefault.supervisor_total_score).toBe("27.1234");
  });

  it("decision 20: CLOSED session writable; archived programme blocks writes, reads served", async () => {
    const seed = await seedScope("SA9");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);
    const base = { ...supervisorCmd, projectId: project.projectId, studentUserId: studentId };

    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED' WHERE id = $1`,
      [seed.sessionId],
    );
    const submitted = await assessment.submit({ ...base, body: submitBody() });
    expect(submitted.status).toBe("SUBMITTED");

    await sql.query(
      `UPDATE programmes SET status = 'ARCHIVED' WHERE id = $1`,
      [seed.programmeId],
    );
    await expectCode(
      assessment.submit({
        ...base,
        body: submitBody({ edit_reason: "Archived programme edit try." }),
      }),
      "PROGRAMME_ARCHIVED",
    );
    const read = await assessment.getAssessments({
      ...supervisorCmd,
      projectId: project.projectId,
    });
    expect(read.assessments[0]?.status).toBe("SUBMITTED");
  });

  it("concurrent submits: exactly one first submission, the other needs an edit reason", async () => {
    const seed = await seedScope("SA10");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const { assessment } = makeServices();
    const supervisorCmd = cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR);
    const studentId = firstRow(project.studentIds);
    const base = { ...supervisorCmd, projectId: project.projectId, studentUserId: studentId };

    const results = await Promise.allSettled([
      assessment.submit({ ...base, body: submitBody() }),
      assessment.submit({ ...base, body: submitBody() }),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const rows = await sql.query<{ status: string; revision_number: number }>(
      `SELECT status, revision_number FROM supervisor_assessments WHERE project_id = $1`,
      [project.projectId],
    );
    expect(rows.rows).toHaveLength(1);
    expect(firstRow(rows.rows).status).toBe("SUBMITTED");
    expect(firstRow(rows.rows).revision_number).toBe(1);
  });
});
