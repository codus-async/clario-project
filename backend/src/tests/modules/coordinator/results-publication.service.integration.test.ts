import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  AcademicOutcome,
  approveResultsResultDtoSchema,
  publishResultsResultDtoSchema,
  RoleCode,
  studentCompletionStatusDtoSchema,
  studentResultBreakdownDtoSchema,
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
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import { BypassMalwareScanner } from "../../../infrastructure/storage/malware-scanner.js";
import { LocalFsStorageAdapter } from "../../../infrastructure/storage/local-fs-storage.js";
import type { CoordinatorDependencies } from "../../../modules/coordinator/deps.js";
import { ResultsPublicationService } from "../../../modules/coordinator/results-publication.service.js";
import { WorkspaceProgressService } from "../../../modules/coordinator/workspace-progress.service.js";
import { AssessmentStructureService } from "../../../modules/workspace/assessment-structure.service.js";
import type { WorkspaceDependencies } from "../../../modules/workspace/document.service.js";
import { StudentResultService } from "../../../modules/workspace/student-result.service.js";

/**
 * Slice 6 Step 7 approval/publication/breakdown/completion
 * (F-59–F-62, FR-204–FR-218, decisions 17–20): bulk
 * all-or-nothing approval incl. re-approval, per-project
 * publication with programme warning, assessment locking,
 * anonymised own-only breakdown, five-condition completion
 * incl. FAIL-terminal, CLOSED carve-out, archived programme,
 * cross-scope 404, IA denial, concurrency exactly-one,
 * audit/outbox content rules, workspace result live.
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
  departmentId: string;
  programmeId: string;
  sessionId: string;
  coordinatorId: string;
  appointmentId: string;
}

async function seedUser(
  institutionId: string,
  code: string,
  name?: string,
): Promise<string> {
  const tag = uniq(code);
  const row = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, 'ACTIVE', FALSE, FALSE) RETURNING id`,
    [
      institutionId,
      `${tag}/001`,
      name ?? `User ${tag}`,
      `${tag.toLowerCase()}@example.edu`,
    ],
  );
  return firstRow(row.rows).id;
}

async function seedScope(code: string): Promise<Seed> {
  const tag = uniq(code);
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status, timezone_iana)
     VALUES ($1, $2, 'Contact', $3, 'ACTIVE', 'Africa/Lagos') RETURNING id`,
    [
      `University ${tag}`,
      tag.toLowerCase().slice(0, 20),
      `${tag.toLowerCase()}@example.edu`,
    ],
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
    [
      institutionId,
      firstRow(faculty.rows).id,
      `Dept ${tag}`,
      tag.slice(0, 20),
    ],
  );
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE') RETURNING id`,
    [
      institutionId,
      firstRow(faculty.rows).id,
      firstRow(department.rows).id,
      `Prog ${tag}`,
      tag.slice(0, 20),
    ],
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
    [
      institutionId,
      coordinatorId,
      firstRow(programme.rows).id,
      firstRow(session.rows).id,
      adminId,
    ],
  );
  const seed: Seed = {
    institutionId,
    adminId,
    departmentId: firstRow(department.rows).id,
    programmeId: firstRow(programme.rows).id,
    sessionId: firstRow(session.rows).id,
    coordinatorId,
    appointmentId: firstRow(appointment.rows).id,
  };
  await seedStructure(seed);
  await seedMilestones(seed);
  return seed;
}

const criterion = (id: string, title: string, max: string) => ({
  criterion_id: id,
  title,
  description: null,
  max_marks: max,
  sequence_order: 1,
});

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
      JSON.stringify([criterion("performance", "Performance", "30.0000")]),
      JSON.stringify([criterion("document", "Document", "40.0000")]),
      JSON.stringify([criterion("defence", "Defence", "30.0000")]),
      JSON.stringify([
        { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: AcademicOutcome.FAIL },
        { letter_grade: "D", min_score: "45.0000", max_score: "50.0000", outcome: AcademicOutcome.PASS },
        { letter_grade: "C", min_score: "50.0000", max_score: "60.0000", outcome: AcademicOutcome.PASS },
        { letter_grade: "B", min_score: "60.0000", max_score: "70.0000", outcome: AcademicOutcome.PASS },
        { letter_grade: "A", min_score: "70.0000", max_score: "100.0000", outcome: AcademicOutcome.PASS },
      ]),
      seed.coordinatorId,
    ],
  );
}

const milestoneIdsBySeed = new Map<string, { interim: string; final: string }>();

async function seedMilestones(seed: Seed): Promise<void> {
  const ids: string[] = [];
  for (const [seq, title, type] of [
    [1, "Interim report", "INTERIM"],
    [2, "Final submission", "FINAL_SUBMISSION"],
  ] as const) {
    const row = await sql.query<{ id: string }>(
      `INSERT INTO programme_milestones
         (institution_id, programme_id, academic_session_id, sequence_number,
          title, milestone_type, description_and_requirements,
          programme_deadline_utc, created_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,$6,'Desc','2027-05-01T00:00:00Z',$7)
       RETURNING id`,
      [
        seed.institutionId,
        seed.programmeId,
        seed.sessionId,
        seq,
        title,
        type,
        seed.coordinatorId,
      ],
    );
    ids.push(firstRow(row.rows).id);
  }
  milestoneIdsBySeed.set(seed.institutionId, {
    interim: ids[0] as string,
    final: ids[1] as string,
  });
}

interface ProjectSeed {
  projectId: string;
  studentIds: string[];
  registrationIds: string[];
  supervisorId: string;
  examinerIds: string[];
}

/**
 * Consolidated-ready project: submitted examiner + supervisor
 * sheets, consolidated rows, approved milestones, status
 * CONSOLIDATED_PENDING_APPROVAL (or overridden).
 */
async function seedReadyProject(
  seed: Seed,
  options: {
    groupSize?: number;
    examinerScores?: { doc: string; defence: string }[];
    supervisorScores?: string[];
    finals?: { score: string; grade: string; outcome: string }[];
    status?: string;
    lifecycle?: string;
    consolidated?: boolean;
  } = {},
): Promise<ProjectSeed> {
  const groupSize = options.groupSize ?? 1;
  const isGroup = groupSize > 1;
  const supervisorId = await seedUser(seed.institutionId, "SUPER", "Dr Supervisor");
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, current_supervisor_user_id,
        required_examiner_panel_size, lifecycle_status, result_approval_status)
     VALUES ($1,$2,$3,$4,'Approved topic title',$5,$6,$7,$8) RETURNING id`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      isGroup ? "GROUP" : "INDIVIDUAL",
      supervisorId,
      (options.examinerScores ?? [{ doc: "34.0000", defence: "24.0000" }]).length,
      options.lifecycle ?? "UNDER_EXAMINATION",
      options.status ?? "CONSOLIDATED_PENDING_APPROVAL",
    ],
  );
  const projectId = firstRow(project.rows).id;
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
  let groupId: string | null = null;
  if (isGroup) {
    const group = await sql.query<{ id: string }>(
      `INSERT INTO project_groups
         (institution_id, programme_id, academic_session_id, project_id,
          group_code, created_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [
        seed.institutionId,
        seed.programmeId,
        seed.sessionId,
        projectId,
        `GRP-${uniq("G")}`,
        seed.coordinatorId,
      ],
    );
    groupId = firstRow(group.rows).id;
  }
  const studentIds: string[] = [];
  const registrationIds: string[] = [];
  for (let i = 0; i < groupSize; i += 1) {
    const studentId = await seedUser(
      seed.institutionId,
      "STUD",
      `Student ${String(i + 1)}`,
    );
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
    registrationIds.push(firstRow(registration.rows).id);
    if (isGroup && groupId !== null) {
      await sql.query(
        `INSERT INTO project_group_members
           (institution_id, group_id, project_id, student_registration_id,
            student_user_id, is_designated_submitter, member_status,
            designated_by_coordinator_id)
         VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7)`,
        [
          seed.institutionId,
          groupId,
          projectId,
          firstRow(registration.rows).id,
          studentId,
          i === 0,
          seed.coordinatorId,
        ],
      );
    }
  }
  // Approved interim + final milestone states (F-62 conditions 2/3).
  const milestones = milestoneIdsBySeed.get(seed.institutionId);
  if (milestones !== undefined) {
    for (const [seq, milestoneId] of [
      [1, milestones.interim],
      [2, milestones.final],
    ] as const) {
      await sql.query(
        `INSERT INTO project_milestone_states
           (institution_id, project_id, milestone_id, sequence_number,
            progress_state, effective_deadline_utc, approved_at)
         VALUES ($1,$2,$3,$4,'APPROVED','2027-05-01T00:00:00Z',NOW())`,
        [seed.institutionId, projectId, milestoneId, seq],
      );
    }
  }
  const examinerIds: string[] = [];
  const examinerScores =
    options.examinerScores ?? [{ doc: "34.0000", defence: "24.0000" }];
  for (const [index, scores] of examinerScores.entries()) {
    const examinerId = await seedUser(
      seed.institutionId,
      "EXAM",
      `Secret Examiner ${String(index + 1)}`,
    );
    examinerIds.push(examinerId);
    const appointment = await sql.query<{ id: string }>(
      `INSERT INTO examiner_appointments
         (institution_id, programme_id, academic_session_id, project_id,
          examiner_user_id, status, appointed_by_coordinator_id)
       VALUES ($1,$2,$3,$4,$5,'ACTIVE',$6) RETURNING id`,
      [
        seed.institutionId,
        seed.programmeId,
        seed.sessionId,
        projectId,
        examinerId,
        seed.coordinatorId,
      ],
    );
    await sql.query(
      `INSERT INTO examiner_assessments
         (institution_id, project_id, examiner_appointment_id, examiner_user_id,
          document_criterion_scores_jsonb, document_subtotal_score,
          defence_criterion_scores_jsonb, defence_subtotal_score,
          examiner_total_score, formal_examination_feedback, status, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Formal examiner feedback text.','SUBMITTED',NOW())`,
      [
        seed.institutionId,
        projectId,
        firstRow(appointment.rows).id,
        examinerId,
        JSON.stringify([
          { criterion_id: "document", awarded_score: scores.doc, max_marks: "40.0000", comment: null },
        ]),
        scores.doc,
        JSON.stringify([
          { criterion_id: "defence", awarded_score: scores.defence, max_marks: "30.0000", comment: null },
        ]),
        scores.defence,
        (Number(scores.doc) + Number(scores.defence)).toFixed(4),
      ],
    );
  }
  const supervisorScores =
    options.supervisorScores ?? studentIds.map(() => "27.0000");
  for (const [index, score] of supervisorScores.entries()) {
    await sql.query(
      `INSERT INTO supervisor_assessments
         (institution_id, project_id, student_registration_id, student_user_id,
          supervisor_user_id, criterion_scores_jsonb, supervisor_total_score,
          qualitative_feedback, status, submitted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'SUBMITTED',NOW())`,
      [
        seed.institutionId,
        projectId,
        registrationIds[index],
        studentIds[index],
        supervisorId,
        JSON.stringify([
          { criterion_id: "performance", awarded_score: score, max_marks: "30.0000", comment: null },
        ]),
        score,
        `Supervisor feedback for student ${String(index + 1)}.`,
      ],
    );
  }
  if (options.consolidated !== false) {
    const finals =
      options.finals ??
      studentIds.map(() => ({ score: "85.00", grade: "A", outcome: "PASS" }));
    for (const [index, final] of finals.entries()) {
      await sql.query(
        `INSERT INTO consolidated_student_results
           (institution_id, programme_id, academic_session_id, project_id,
            student_registration_id, student_user_id,
            consolidated_examiner_doc_score, consolidated_examiner_defence_score,
            consolidated_examiner_total_score, individual_supervisor_score,
            gross_score, effective_late_penalty, net_unrounded_score,
            final_rounded_score, letter_grade, academic_outcome,
            consolidation_method_used, cond_assessments_completed)
         VALUES ($1,$2,$3,$4,$5,$6,'34.0000','24.0000','58.0000',$7,
                 $8,'0.0000',$8,$9,$10,$11,'ARITHMETIC_MEAN',TRUE)`,
        [
          seed.institutionId,
          seed.programmeId,
          seed.sessionId,
          projectId,
          registrationIds[index],
          studentIds[index],
          supervisorScores[index],
          (58 + Number(supervisorScores[index])).toFixed(4),
          final.score,
          final.grade,
          final.outcome,
        ],
      );
    }
  }
  return { projectId, studentIds, registrationIds, supervisorId, examinerIds };
}

function makeServices() {
  const workspaceDeps: WorkspaceDependencies = {
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    storage: new LocalFsStorageAdapter({
      root: "/tmp/clario-results-publication-test",
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    }),
    malwareScanner: new BypassMalwareScanner(),
  };
  const coordinatorDeps: CoordinatorDependencies = {
    prisma: db,
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(Buffer.alloc(32, 7).toString("base64")),
  };
  const structure = new AssessmentStructureService({
    dependencies: workspaceDeps,
  });
  return {
    results: new ResultsPublicationService({
      dependencies: coordinatorDeps,
    }),
    student: new StudentResultService({
      dependencies: workspaceDeps,
      assessmentStructureService: structure,
    }),
    workspace: new WorkspaceProgressService({
      dependencies: coordinatorDeps,
    }),
  };
}

function cmd(
  seed: Seed,
  userId: string,
  role: RoleCode,
  appointmentId: string | null = null,
) {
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
    appointmentId: appointmentId as string,
  };
}
function coordinatorCmd(seed: Seed) {
  return cmd(seed, seed.coordinatorId, RoleCode.PROJECT_COORDINATOR, seed.appointmentId);
}
function studentCmd(seed: Seed, studentId: string) {
  return { ...cmd(seed, studentId, RoleCode.STUDENT), appointmentId: null };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return error as AppError;
  }
  throw new Error(`expected ${code}`);
}

async function projectRow(projectId: string) {
  const row = await sql.query<{
    result_approval_status: string;
    lifecycle_status: string;
    approved_at: Date | null;
    published_at: Date | null;
  }>(
    `SELECT result_approval_status, lifecycle_status, approved_at, published_at
     FROM projects WHERE id = $1`,
    [projectId],
  );
  return firstRow(row.rows);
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

describe("approval/publication/breakdown/completion (F-59–F-62)", () => {
  it("group approve+publish: anonymised own breakdown, completion, locks, outbox/audit clean, workspace live", async () => {
    const seed = await seedScope("RP1");
    const services = makeServices();
    const group = await seedReadyProject(seed, {
      groupSize: 2,
      examinerScores: [
        { doc: "33.0000", defence: "22.5000" },
        { doc: "35.0000", defence: "25.5000" },
      ],
      supervisorScores: ["27.0000", "20.0000"],
      finals: [
        { score: "85.00", grade: "A", outcome: "PASS" },
        { score: "78.00", grade: "A", outcome: "PASS" },
      ],
    });
    const other = await seedReadyProject(seed, {});

    // Publish before approval -> 409, nothing changes.
    await expectCode(
      services.results.publishResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [group.projectId] },
      }),
      "RESULT_PUBLICATION_STATE_CONFLICT",
    );

    // Unpublished breakdown 403 (FR-215); completion checklist no outcome.
    const early = await expectCode(
      services.student.resultBreakdown({
        ...studentCmd(seed, group.studentIds[0] as string),
        projectId: group.projectId,
      }),
      "RESULT_NOT_PUBLISHED",
    );
    expect(early.status).toBe(403);
    const earlyCompletion = await services.student.completionStatus({
      ...studentCmd(seed, group.studentIds[0] as string),
      projectId: group.projectId,
    });
    expect(studentCompletionStatusDtoSchema.parse(earlyCompletion)).toBeTruthy();
    expect(earlyCompletion.status).toBe("IN_PROGRESS");
    expect(earlyCompletion.academic_outcome).toBeNull();
    expect(earlyCompletion.conditions.result_published_and_passed).toBe(false);
    expect(earlyCompletion.conditions.assessments_completed).toBe(true);

    const approved = await services.results.approveResults({
      ...coordinatorCmd(seed),
      body: { project_ids: [group.projectId] },
    });
    expect(approveResultsResultDtoSchema.parse(approved)).toBeTruthy();
    expect(approved.items[0]?.lifecycle_status).toBe("RESULTS_APPROVED");
    expect((await projectRow(group.projectId)).approved_at).not.toBeNull();
    // Re-approve -> 409 exactly-one semantics.
    await expectCode(
      services.results.approveResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [group.projectId] },
      }),
      "RESULT_APPROVAL_STATE_CONFLICT",
    );

    // Per-project publish with unpublished programme-mate: warning.
    const published = await services.results.publishResults({
      ...coordinatorCmd(seed),
      body: { project_ids: [group.projectId] },
    });
    expect(publishResultsResultDtoSchema.parse(published)).toBeTruthy();
    expect(published.items[0]?.lifecycle_status).toBe("COMPLETED");
    expect(published.programme_completeness).toMatchObject({
      total_projects: 2,
      published_projects: 1,
      unpublished_projects: 1,
      is_complete: false,
    });
    expect(published.programme_completeness.warning).toContain("decision 17");
    expect(other.projectId).not.toBe(group.projectId);

    // Sheets locked, rows published with cond flags.
    const sheets = await sql.query<{ status: string }>(
      `SELECT status FROM examiner_assessments WHERE project_id = $1
       UNION ALL SELECT status FROM supervisor_assessments WHERE project_id = $1`,
      [group.projectId],
    );
    expect(sheets.rows.every((r) => r.status === "PUBLISHED_LOCKED")).toBe(true);
    const rows = await sql.query<{
      is_published: boolean;
      cond_result_published_and_passed: boolean;
    }>(
      `SELECT is_published, cond_result_published_and_passed
       FROM consolidated_student_results WHERE project_id = $1`,
      [group.projectId],
    );
    expect(rows.rows).toHaveLength(2);
    expect(rows.rows.every((r) => r.is_published && r.cond_result_published_and_passed)).toBe(true);

    // Own breakdown: anonymised examiners, named supervisor, own score only.
    const breakdown = await services.student.resultBreakdown({
      ...studentCmd(seed, group.studentIds[0] as string),
      projectId: group.projectId,
    });
    expect(studentResultBreakdownDtoSchema.parse(breakdown)).toBeTruthy();
    expect(breakdown.examiners.map((e) => e.label)).toEqual([
      "Examiner 1",
      "Examiner 2",
    ]);
    expect(breakdown.supervisor.supervisor_full_name).toBe("Dr Supervisor");
    expect(breakdown.supervisor.score).toBe("27.0000");
    expect(breakdown.consolidated.final_rounded_score).toBe("85.00");
    expect(breakdown.completion).toMatchObject({
      all_conditions_met: true,
      status: "COMPLETED",
      is_completed: true,
    });
    const wire = JSON.stringify(breakdown);
    expect(wire).not.toContain("Secret Examiner");
    for (const examinerId of group.examinerIds) {
      expect(wire).not.toContain(examinerId);
    }
    expect(wire).not.toContain("Supervisor feedback for student 2");
    expect(wire).not.toContain(group.studentIds[1] as string);

    const second = await services.student.resultBreakdown({
      ...studentCmd(seed, group.studentIds[1] as string),
      projectId: group.projectId,
    });
    expect(second.supervisor.score).toBe("20.0000");
    expect(JSON.stringify(second)).not.toContain(
      "Supervisor feedback for student 1",
    );

    const completion = await services.student.completionStatus({
      ...studentCmd(seed, group.studentIds[0] as string),
      projectId: group.projectId,
    });
    expect(completion).toMatchObject({
      status: "COMPLETED",
      is_completed: true,
      all_conditions_met: true,
      academic_outcome: "PASS",
      lifecycle_status: "COMPLETED",
    });

    // Workspace result live for owner, null for supervisor/coordinator.
    const ownerWorkspace = await services.workspace.getProjectWorkspace({
      ...studentCmd(seed, group.studentIds[0] as string),
      projectId: group.projectId,
    });
    expect(ownerWorkspace.published_result?.final_rounded_score).toBe("85.00");
    const supervisorWorkspace = await services.workspace.getProjectWorkspace({
      ...cmd(seed, group.supervisorId, RoleCode.PROJECT_SUPERVISOR),
      appointmentId: null,
      projectId: group.projectId,
    });
    expect(supervisorWorkspace.published_result).toBeNull();

    // Outbox: one per student, summary+link, no scores/feedback.
    const outbox = await sql.query<{ payload_jsonb: Record<string, unknown> }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
       WHERE aggregate_id = $1 AND event_type = 'RESULT_PUBLICATION_NOTIFICATION'`,
      [group.projectId],
    );
    expect(outbox.rows).toHaveLength(2);
    const payloadWire = JSON.stringify(outbox.rows);
    expect(payloadWire).toContain("/result-breakdown");
    expect(payloadWire).not.toContain("final_rounded_score");
    expect(payloadWire).not.toContain("letter_grade");
    expect(payloadWire).not.toContain("academic_outcome");
    expect(payloadWire).not.toContain("feedback");
    // Audit: approve+publish, scores/status, never feedback.
    const audits = await sql.query<{
      action_code: string;
      resulting_state_jsonb: unknown;
    }>(
      `SELECT action_code, resulting_state_jsonb FROM audit_logs
       WHERE project_id = $1 AND action_code IN ('RESULT_APPROVED','RESULT_PUBLISHED')
       ORDER BY created_at`,
      [group.projectId],
    );
    expect(audits.rows.map((r) => r.action_code)).toEqual([
      "RESULT_APPROVED",
      "RESULT_PUBLISHED",
    ]);
    expect(JSON.stringify(audits.rows)).not.toContain("feedback text");
    expect(JSON.stringify(audits.rows)).not.toContain("Supervisor feedback");

    // Second publish 409.
    await expectCode(
      services.results.publishResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [group.projectId] },
      }),
      "RESULT_PUBLICATION_STATE_CONFLICT",
    );
  });

  it("bulk all-or-nothing, cross-scope 404, reapproval, IA/non-member denial", async () => {
    const seed = await seedScope("RP2");
    const services = makeServices();
    const ready = await seedReadyProject(seed, {});
    const incomplete = await seedReadyProject(seed, {
      status: "INCOMPLETE_ASSESSMENTS",
      consolidated: false,
    });
    const reapproval = await seedReadyProject(seed, {
      status: "PENDING_COORDINATOR_REAPPROVAL",
    });

    await expectCode(
      services.results.approveResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [ready.projectId, incomplete.projectId] },
      }),
      "RESULT_APPROVAL_STATE_CONFLICT",
    );
    // All-or-nothing: ready untouched.
    expect((await projectRow(ready.projectId)).result_approval_status).toBe(
      "CONSOLIDATED_PENDING_APPROVAL",
    );

    // Cross-scope / missing indistinguishable 404.
    const otherSeed = await seedScope("RP2X");
    const foreign = await seedReadyProject(otherSeed, {});
    const cross = await expectCode(
      services.results.approveResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [ready.projectId, foreign.projectId] },
      }),
      "RESOURCE_NOT_FOUND",
    );
    expect(cross.status).toBe(404);
    expect((await projectRow(ready.projectId)).result_approval_status).toBe(
      "CONSOLIDATED_PENDING_APPROVAL",
    );

    // IA denied at service layer (PEP pins cover the prefix).
    await expectCode(
      services.results.approveResults({
        ...cmd(seed, seed.adminId, RoleCode.INSTITUTIONAL_ADMIN, seed.appointmentId),
        body: { project_ids: [ready.projectId] },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    // Non-member student denied; IA student-surface denied.
    const outsider = await seedUser(seed.institutionId, "OUT", "Outsider");
    await expectCode(
      services.student.resultBreakdown({
        ...studentCmd(seed, outsider),
        projectId: ready.projectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      services.student.completionStatus({
        ...cmd(seed, seed.adminId, RoleCode.INSTITUTIONAL_ADMIN),
        appointmentId: null,
        projectId: ready.projectId,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );

    // Bulk approve ready + reapproval together.
    const approved = await services.results.approveResults({
      ...coordinatorCmd(seed),
      body: { project_ids: [ready.projectId, reapproval.projectId] },
    });
    expect(approved.approved_count).toBe(2);
    const published = await services.results.publishResults({
      ...coordinatorCmd(seed),
      body: { project_ids: [ready.projectId, reapproval.projectId] },
    });
    expect(published.published_count).toBe(2);
    expect(published.programme_completeness.unpublished_projects).toBe(1);
  });

  it("FAIL completes terminally; concurrent publish exactly-one", async () => {
    const seed = await seedScope("RP3");
    const services = makeServices();
    const failing = await seedReadyProject(seed, {
      supervisorScores: ["10.0000"],
      finals: [{ score: "40.00", grade: "F", outcome: "FAIL" }],
    });
    await services.results.approveResults({
      ...coordinatorCmd(seed),
      body: { project_ids: [failing.projectId] },
    });
    const attempts = await Promise.allSettled([
      services.results.publishResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [failing.projectId] },
      }),
      services.results.publishResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [failing.projectId] },
      }),
    ]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((a) => a.status === "rejected")).toHaveLength(1);
    const row = await projectRow(failing.projectId);
    expect(row.lifecycle_status).toBe("COMPLETED");
    expect(row.result_approval_status).toBe("PUBLISHED");
    const audits = await sql.query(
      `SELECT id FROM audit_logs WHERE project_id = $1 AND action_code = 'RESULT_PUBLISHED'`,
      [failing.projectId],
    );
    expect(audits.rows).toHaveLength(1);
    const outbox = await sql.query(
      `SELECT id FROM transactional_outbox_events
       WHERE aggregate_id = $1 AND event_type = 'RESULT_PUBLICATION_NOTIFICATION'`,
      [failing.projectId],
    );
    expect(outbox.rows).toHaveLength(1);

    const completion = await services.student.completionStatus({
      ...studentCmd(seed, failing.studentIds[0] as string),
      projectId: failing.projectId,
    });
    expect(completion).toMatchObject({
      status: "COMPLETED",
      is_completed: true,
      all_conditions_met: false,
      academic_outcome: "FAIL",
      letter_grade: "F",
    });
    expect(completion.conditions.result_published_and_passed).toBe(false);
    const breakdown = await services.student.resultBreakdown({
      ...studentCmd(seed, failing.studentIds[0] as string),
      projectId: failing.projectId,
    });
    expect(breakdown.consolidated.academic_outcome).toBe("FAIL");
    expect(breakdown.completion.status).toBe("COMPLETED");
  });

  it("concurrent approve exactly-one; CLOSED carve-out; archived programme 409", async () => {
    const seed = await seedScope("RP4");
    const services = makeServices();
    const ready = await seedReadyProject(seed, {});
    const attempts = await Promise.allSettled([
      services.results.approveResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [ready.projectId] },
      }),
      services.results.approveResults({
        ...coordinatorCmd(seed),
        body: { project_ids: [ready.projectId] },
      }),
    ]);
    expect(attempts.filter((a) => a.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter((a) => a.status === "rejected")).toHaveLength(1);
    const audits = await sql.query(
      `SELECT id FROM audit_logs WHERE project_id = $1 AND action_code = 'RESULT_APPROVED'`,
      [ready.projectId],
    );
    expect(audits.rows).toHaveLength(1);

    // CLOSED session: publish still writable (decision 20).
    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED' WHERE id = $1`,
      [seed.sessionId],
    );
    const published = await services.results.publishResults({
      ...coordinatorCmd(seed),
      body: { project_ids: [ready.projectId] },
    });
    expect(published.published_count).toBe(1);
    // Student reads still served in CLOSED session.
    const breakdown = await services.student.resultBreakdown({
      ...studentCmd(seed, ready.studentIds[0] as string),
      projectId: ready.projectId,
    });
    expect(breakdown.consolidated.final_rounded_score).toBe("85.00");

    // Archived programme blocks writes 409.
    const seed2 = await seedScope("RP5");
    const ready2 = await seedReadyProject(seed2, {});
    await sql.query(`UPDATE programmes SET status = 'ARCHIVED' WHERE id = $1`, [
      seed2.programmeId,
    ]);
    const archived = await expectCode(
      services.results.approveResults({
        ...coordinatorCmd(seed2),
        body: { project_ids: [ready2.projectId] },
      }),
      "PROGRAMME_ARCHIVED",
    );
    expect(archived.status).toBe(409);
  });
});
