import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  AcademicOutcome,
  assessmentMonitoringDtoSchema,
  assessmentReminderResultDtoSchema,
  consolidatedSheetDtoSchema,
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
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import { BypassMalwareScanner } from "../../../infrastructure/storage/malware-scanner.js";
import { LocalFsStorageAdapter } from "../../../infrastructure/storage/local-fs-storage.js";
import { AssessmentMonitoringService } from "../../../modules/coordinator/assessment-monitoring.service.js";
import type { CoordinatorDependencies } from "../../../modules/coordinator/deps.js";
import { ExaminerAppointmentService } from "../../../modules/coordinator/examiner-appointment.service.js";
import { AssessmentStructureService } from "../../../modules/workspace/assessment-structure.service.js";
import type { WorkspaceDependencies } from "../../../modules/workspace/document.service.js";
import { ExaminerAssessmentService } from "../../../modules/workspace/examiner-assessment.service.js";
import { LatePenaltyService } from "../../../modules/workspace/late-penalty.service.js";
import { SupervisorAssessmentService } from "../../../modules/workspace/supervisor-assessment.service.js";

/**
 * Slice 6 Step 6 monitoring + consolidation (F-57/F-58,
 * FR-199–FR-203): completeness/bottleneck monitoring, coordinator
 * sheet with submitted sheets + penalty breakdown, consolidation
 * gating (decision 6/BR-20), group shared-examiner + individual
 * supervisor (AC-F58-01), penalty counted once per milestone,
 * auto-consolidation on the completing submission (FR-202),
 * edit invalidation vs post-approval recalculation (BR-NEW-03),
 * penalty-override recalculation, appointment invalidation,
 * concurrent consolidation exactly-one, coordinator-only
 * visibility, cross-scope 404, CLOSED carve-out, archived
 * programme, audit/outbox content rules.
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

const criterion = (id: string, title: string, max: string) => ({
  criterion_id: id,
  title,
  description: null,
  max_marks: max,
  sequence_order: 1,
});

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
      options.dueUtc ?? null,
      seed.coordinatorId,
    ],
  );
}

interface ProjectSeed {
  projectId: string;
  studentIds: string[];
  registrationIds: string[];
  supervisorId: string;
}

async function seedProject(
  seed: Seed,
  options: {
    groupSize?: number;
    requiredExaminers?: number;
    lifecycle?: string;
  } = {},
): Promise<ProjectSeed> {
  const groupSize = options.groupSize ?? 1;
  const isGroup = groupSize > 1;
  const supervisorId = await seedUser(seed.institutionId, "SUPER", "Dr Supervisor");
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, current_supervisor_user_id,
        required_examiner_panel_size, lifecycle_status)
     VALUES ($1,$2,$3,$4,'Approved topic title',$5,$6,$7) RETURNING id`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      isGroup ? "GROUP" : "INDIVIDUAL",
      supervisorId,
      options.requiredExaminers ?? 1,
      options.lifecycle ?? "UNDER_EXAMINATION",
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
  return { projectId, studentIds, registrationIds, supervisorId };
}

async function seedExaminer(
  seed: Seed,
  projectId: string,
  scores: { doc: string; defence: string } | null,
  name = "Dr Examiner",
): Promise<string> {
  const examinerId = await seedUser(seed.institutionId, "EXAM", name);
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
  const total =
    scores === null
      ? "0.0000"
      : (
          Number(scores.doc) + Number(scores.defence)
        ).toFixed(4);
  await sql.query(
    `INSERT INTO examiner_assessments
       (institution_id, project_id, examiner_appointment_id, examiner_user_id,
        document_criterion_scores_jsonb, document_subtotal_score,
        defence_criterion_scores_jsonb, defence_subtotal_score,
        examiner_total_score, formal_examination_feedback, status, submitted_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [
      seed.institutionId,
      projectId,
      firstRow(appointment.rows).id,
      examinerId,
      JSON.stringify(
        scores === null
          ? []
          : [
              {
                criterion_id: "document",
                awarded_score: scores.doc,
                max_marks: "40.0000",
                comment: null,
              },
            ],
      ),
      scores?.doc ?? "0.0000",
      JSON.stringify(
        scores === null
          ? []
          : [
              {
                criterion_id: "defence",
                awarded_score: scores.defence,
                max_marks: "30.0000",
                comment: null,
              },
            ],
      ),
      scores?.defence ?? "0.0000",
      total,
      scores === null ? null : "Formal examiner feedback text.",
      scores === null ? "PENDING" : "SUBMITTED",
      scores === null ? null : new Date(),
    ],
  );
  return examinerId;
}

async function seedSupervisorSheet(
  seed: Seed,
  project: ProjectSeed,
  index: number,
  score: string | null,
): Promise<void> {
  await sql.query(
    `INSERT INTO supervisor_assessments
       (institution_id, project_id, student_registration_id, student_user_id,
        supervisor_user_id, criterion_scores_jsonb, supervisor_total_score,
        qualitative_feedback, status, submitted_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      seed.institutionId,
      project.projectId,
      project.registrationIds[index],
      project.studentIds[index],
      project.supervisorId,
      JSON.stringify(
        score === null
          ? []
          : [
              {
                criterion_id: "performance",
                awarded_score: score,
                max_marks: "30.0000",
                comment: null,
              },
            ],
      ),
      score ?? "0.0000",
      score === null ? null : "Qualitative supervisor feedback.",
      score === null ? "PENDING" : "SUBMITTED",
      score === null ? null : new Date(),
    ],
  );
}

/** Final milestone + approved version + defence COMPLETED + penalties. */
async function seedFinalAndPenalties(
  seed: Seed,
  project: ProjectSeed,
  penalties: { version: number; marks: string }[],
): Promise<string[]> {
  const milestone = await sql.query<{ id: string }>(
    `INSERT INTO programme_milestones
       (institution_id, programme_id, academic_session_id, sequence_number,
        title, milestone_type, description_and_requirements,
        programme_deadline_utc, created_by_coordinator_id)
     VALUES ($1,$2,$3,1,'Final submission','FINAL_SUBMISSION','Final',
             '2027-05-01T00:00:00Z',$4) RETURNING id`,
    [seed.institutionId, seed.programmeId, seed.sessionId, seed.coordinatorId],
  );
  const milestoneId = firstRow(milestone.rows).id;
  const state = await sql.query<{ id: string }>(
    `INSERT INTO project_milestone_states
       (institution_id, project_id, milestone_id, sequence_number,
        progress_state, effective_deadline_utc, latest_version_number)
     VALUES ($1,$2,$3,1,'APPROVED','2027-05-01T00:00:00Z',$4) RETURNING id`,
    [
      seed.institutionId,
      project.projectId,
      milestoneId,
      Math.max(...penalties.map((p) => p.version), 1),
    ],
  );
  const stateId = firstRow(state.rows).id;
  const penaltyIds: string[] = [];
  let approvedVersionId: string | null = null;
  for (const penalty of penalties) {
    const tag = uniq("OBJ");
    const object = await sql.query<{ id: string }>(
      `INSERT INTO storage_objects
         (institution_id, project_id, uploaded_by_user_id, document_category,
          storage_bucket, storage_object_key, sanitized_file_name,
          validated_extension, validated_mime_type, file_size_bytes,
          sha256_checksum, malware_scan_status, encryption_key_ref,
          upload_idempotency_token, is_immutable_formal_version)
       VALUES ($1,$2,$3,'FINAL_PROJECT_SUBMISSION','test-bucket',$4,
               'final.pdf','pdf','application/pdf',1024,$5,'CLEAN',
               'test-key',$6,TRUE) RETURNING id`,
      [
        seed.institutionId,
        project.projectId,
        project.studentIds[0],
        `institutions/${seed.institutionId}/projects/${project.projectId}/${tag}`,
        "a".repeat(64),
        `token-${tag}`,
      ],
    );
    const version = await sql.query<{ id: string }>(
      `INSERT INTO submission_versions
         (institution_id, project_id, milestone_id, project_milestone_state_id,
          version_number, storage_object_id, submitted_by_user_id,
          effective_deadline_at_receipt, revision_summary_note, is_late, late_duration_minutes,
          late_duration_days_ceil, review_decision, idempotency_upload_token)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'2027-05-01T00:00:00Z',$9,TRUE,1440,1,
               'APPROVED',$8) RETURNING id`,
      [
        seed.institutionId,
        project.projectId,
        milestoneId,
        stateId,
        penalty.version,
        firstRow(object.rows).id,
        project.studentIds[0],
        `version-token-${tag}`,
        penalty.version > 1 ? "Addressed all examiner comments fully" : null,
      ],
    );
    approvedVersionId = firstRow(version.rows).id;
    const row = await sql.query<{ id: string }>(
      `INSERT INTO project_late_penalties
         (institution_id, project_id, submission_version_id,
          late_duration_minutes, calculated_penalty_marks,
          effective_penalty_marks)
       VALUES ($1,$2,$3,1440,$4,$4) RETURNING id`,
      [seed.institutionId, project.projectId, approvedVersionId, penalty.marks],
    );
    penaltyIds.push(firstRow(row.rows).id);
  }
  await sql.query(
    `UPDATE project_milestone_states SET approved_version_id = $1, approved_at = NOW() WHERE id = $2`,
    [approvedVersionId, stateId],
  );
  await sql.query(
    `INSERT INTO defence_schedules
       (institution_id, programme_id, academic_session_id, project_id,
        defence_date, start_time_utc, end_time_utc, venue_location,
        status, scheduled_by_coordinator_id)
     VALUES ($1,$2,$3,$4,'2027-05-10','2027-05-10T09:00:00Z',
             '2027-05-10T10:00:00Z','Hall A','COMPLETED',$5)`,
    [
      seed.institutionId,
      seed.programmeId,
      seed.sessionId,
      project.projectId,
      seed.coordinatorId,
    ],
  );
  return penaltyIds;
}

function makeServices() {
  const workspaceDeps: WorkspaceDependencies = {
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    storage: new LocalFsStorageAdapter({
      root: "/tmp/clario-assessment-monitoring-test",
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
    payloadCipher: new PayloadCipher(
      Buffer.alloc(32, 7).toString("base64"),
    ),
  };
  const structure = new AssessmentStructureService({
    dependencies: workspaceDeps,
  });
  return {
    monitoring: new AssessmentMonitoringService({
      dependencies: coordinatorDeps,
    }),
    appointments: new ExaminerAppointmentService({
      dependencies: coordinatorDeps,
    }),
    examinerAssessment: new ExaminerAssessmentService({
      dependencies: workspaceDeps,
      assessmentStructureService: structure,
    }),
    supervisorAssessment: new SupervisorAssessmentService({
      dependencies: workspaceDeps,
      assessmentStructureService: structure,
    }),
    latePenalty: new LatePenaltyService({ dependencies: workspaceDeps }),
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
  return cmd(
    seed,
    seed.coordinatorId,
    RoleCode.PROJECT_COORDINATOR,
    seed.appointmentId,
  );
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

async function projectStatus(projectId: string): Promise<string> {
  const row = await sql.query<{ result_approval_status: string }>(
    `SELECT result_approval_status FROM projects WHERE id = $1`,
    [projectId],
  );
  return firstRow(row.rows).result_approval_status;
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

describe("assessment monitoring + consolidation (F-57/F-58)", () => {
  it("AC-F57-01/AC-F58-01: monitoring completeness, group consolidation, sheet, audit/outbox clean", async () => {
    const seed = await seedScope("AM1");
    await seedStructure(seed, { dueUtc: "2020-01-01T00:00:00.000Z" });
    const ready = await seedProject(seed, {
      groupSize: 2,
      requiredExaminers: 2,
    });
    await seedExaminer(seed, ready.projectId, {
      doc: "33.0000",
      defence: "22.5000",
    }, "Examiner One");
    await seedExaminer(seed, ready.projectId, {
      doc: "35.0000",
      defence: "25.5000",
    }, "Examiner Two");
    await seedSupervisorSheet(seed, ready, 0, "27.0000");
    await seedSupervisorSheet(seed, ready, 1, "20.0000");
    const awaiting = await seedProject(seed, { requiredExaminers: 2 });
    const pendingExaminer = await seedExaminer(
      seed,
      awaiting.projectId,
      null,
      "Pending Eze",
    );
    await seedExaminer(seed, awaiting.projectId, {
      doc: "30.0000",
      defence: "20.0000",
    });
    // No supervisor sheet: overdue against the past due date.

    const { monitoring } = makeServices();
    const list = await monitoring.monitoring({
      ...coordinatorCmd(seed),
      query: { limit: 25 },
    });
    expect(assessmentMonitoringDtoSchema.parse(list)).toEqual(list);
    expect(list.aggregates.total_projects).toBe(2);
    expect(list.aggregates.ready_for_consolidation).toBe(1);
    expect(list.aggregates.awaiting_assessments).toBe(1);
    expect(list.aggregates.incomplete_examiner_projects).toBe(1);
    expect(list.aggregates.incomplete_supervisor_projects).toBe(1);
    expect(list.aggregates.overdue_supervisor_projects).toBe(1);
    const readyItem = list.items.find((i) => i.project_id === ready.projectId);
    expect(readyItem?.readiness_status).toBe("READY_FOR_CONSOLIDATION");
    expect(readyItem?.submitted_examiner_count).toBe(2);
    expect(readyItem?.supervisor_submitted_count).toBe(2);
    expect(readyItem?.students[0]?.supervisor_total_score).toBe("27.0000");
    const awaitingItem = list.items.find(
      (i) => i.project_id === awaiting.projectId,
    );
    expect(awaitingItem?.readiness_status).toBe("AWAITING_ASSESSMENTS");
    expect(awaitingItem?.is_supervisor_overdue).toBe(true);
    expect(
      awaitingItem?.examiners.find(
        (e) => e.examiner_user_id === pendingExaminer,
      )?.examiner_total_score,
    ).toBeNull();

    // Bottleneck filters (FR-201).
    const bottleneck = await monitoring.monitoring({
      ...coordinatorCmd(seed),
      query: { limit: 25, incomplete_examiner: true, overdue: true },
    });
    expect(bottleneck.items.map((i) => i.project_id)).toEqual([
      awaiting.projectId,
    ]);
    const byPending = await monitoring.monitoring({
      ...coordinatorCmd(seed),
      query: { limit: 25, pending_examiner_user_id: pendingExaminer },
    });
    expect(byPending.filtered_total).toBe(1);
    const page = await monitoring.monitoring({
      ...coordinatorCmd(seed),
      query: { limit: 1 },
    });
    expect(page.has_more).toBe(true);
    const page2 = await monitoring.monitoring({
      ...coordinatorCmd(seed),
      query: { limit: 1, cursor: page.next_cursor as string },
    });
    expect(page2.items[0]?.project_id).not.toBe(page.items[0]?.project_id);

    // Incomplete consolidation blocked (decision 6).
    await expectCode(
      monitoring.consolidate({
        ...coordinatorCmd(seed),
        projectId: awaiting.projectId,
      }),
      "ASSESSMENT_CONSOLIDATION_INCOMPLETE",
    );

    // Consolidate the ready group: shared 58 + individual 27/20.
    const sheet = await monitoring.consolidate({
      ...coordinatorCmd(seed),
      projectId: ready.projectId,
    });
    expect(consolidatedSheetDtoSchema.parse(sheet)).toEqual(sheet);
    expect(sheet.readiness_status).toBe("CONSOLIDATED_PENDING_APPROVAL");
    expect(sheet.consolidated_examiner_total_score).toBe("58.0000");
    expect(sheet.results.map((r) => r.final_rounded_score)).toEqual([
      "85.00",
      "78.00",
    ]);
    expect(sheet.results.every((r) => r.letter_grade === "A")).toBe(true);
    expect(sheet.examiner_sheets[0]?.formal_examination_feedback).toContain(
      "Formal examiner feedback",
    );
    expect(sheet.supervisor_sheets[0]?.qualitative_feedback).toContain(
      "Qualitative supervisor feedback",
    );
    expect(await projectStatus(ready.projectId)).toBe(
      "CONSOLIDATED_PENDING_APPROVAL",
    );

    // Identical refresh is a no-op: still one consolidation audit.
    const again = await monitoring.consolidate({
      ...coordinatorCmd(seed),
      projectId: ready.projectId,
    });
    expect(again.results.map((r) => r.final_rounded_score)).toEqual([
      "85.00",
      "78.00",
    ]);
    const audits = await sql.query<{
      action_code: string;
      resulting_state_jsonb: unknown;
    }>(
      `SELECT action_code, resulting_state_jsonb FROM audit_logs
        WHERE institution_id = $1 AND action_code = 'RESULT_CONSOLIDATED'`,
      [seed.institutionId],
    );
    expect(audits.rows).toHaveLength(1);
    expect(JSON.stringify(audits.rows)).not.toContain("feedback");
    // Coordinator-triggered refresh sends no outbox scores email.
    const outbox = await sql.query(
      `SELECT id FROM transactional_outbox_events
        WHERE institution_id = $1
          AND event_type = 'RESULT_CONSOLIDATION_NOTIFICATION'`,
      [seed.institutionId],
    );
    expect(outbox.rows).toHaveLength(0);

    // Reminder to the pending examiner (FR-201), summary only.
    const reminder = await monitoring.sendReminder({
      ...coordinatorCmd(seed),
      projectId: awaiting.projectId,
      body: { recipient_type: "EXAMINER", recipient_user_id: pendingExaminer },
    });
    expect(assessmentReminderResultDtoSchema.parse(reminder)).toEqual(
      reminder,
    );
    const reminderOutbox = await sql.query<{ payload_jsonb: unknown }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE institution_id = $1
          AND event_type = 'ASSESSMENT_REMINDER_NOTIFICATION'`,
      [seed.institutionId],
    );
    expect(reminderOutbox.rows).toHaveLength(1);
    expect(JSON.stringify(reminderOutbox.rows)).not.toContain("50.0000");
  });

  it("penalty counted once per milestone; override recalculates; approved override flips re-approval", async () => {
    const seed = await seedScope("AM2");
    await seedStructure(seed);
    const project = await seedProject(seed);
    await seedExaminer(seed, project.projectId, {
      doc: "30.0000",
      defence: "20.0000",
    });
    await seedSupervisorSheet(seed, project, 0, "20.0000");
    // v1 penalty 4 (superseded), v2 penalty 6 (approved/latest counts).
    const penaltyIds = await seedFinalAndPenalties(seed, project, [
      { version: 1, marks: "4.0000" },
      { version: 2, marks: "6.0000" },
    ]);
    const { monitoring, latePenalty } = makeServices();
    const sheet = await monitoring.consolidate({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(sheet.effective_late_penalty_total).toBe("6.0000");
    expect(
      sheet.late_penalties.map((p) => p.counted_in_consolidation),
    ).toEqual([false, true]);
    expect(sheet.results[0]?.gross_score).toBe("70.0000");
    expect(sheet.results[0]?.net_unrounded_score).toBe("64.0000");
    expect(sheet.results[0]?.final_rounded_score).toBe("64.00");

    await latePenalty.overridePenalty({
      ...cmd(
        seed,
        seed.coordinatorId,
        RoleCode.PROJECT_COORDINATOR,
        seed.appointmentId,
      ),
      penaltyId: penaltyIds[1] as string,
      body: {
        override_action: "WAIVE_COMPLETELY",
        overridden_penalty_marks: null,
        justification: "Verified hospital admission certificate provided",
      },
    } as never);
    const after = await monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(after.effective_late_penalty_total).toBe("0.0000");
    expect(after.results[0]?.final_rounded_score).toBe("70.00");
    expect(await projectStatus(project.projectId)).toBe(
      "CONSOLIDATED_PENDING_APPROVAL",
    );

    // Approved + override (re-override to 2) flips to re-approval.
    await sql.query(
      `UPDATE projects SET result_approval_status = 'APPROVED_READY_FOR_PUBLICATION' WHERE id = $1`,
      [project.projectId],
    );
    await latePenalty.overridePenalty({
      ...cmd(
        seed,
        seed.coordinatorId,
        RoleCode.PROJECT_COORDINATOR,
        seed.appointmentId,
      ),
      penaltyId: penaltyIds[1] as string,
      body: {
        override_action: "ADJUST_VALUE",
        overridden_penalty_marks: "2.0000",
        justification: "Partial waiver after departmental review meeting",
      },
    } as never);
    expect(await projectStatus(project.projectId)).toBe(
      "PENDING_COORDINATOR_REAPPROVAL",
    );
    const reapproval = await monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(reapproval.results[0]?.final_rounded_score).toBe("68.00");
  });

  it("auto-consolidates on completing supervisor submission; edit invalidates; refresh restores; approved edit recalculates", async () => {
    const seed = await seedScope("AM3");
    await seedStructure(seed);
    const project = await seedProject(seed);
    const examinerId = await seedExaminer(seed, project.projectId, {
      doc: "33.0000",
      defence: "22.5000",
    });
    await seedFinalAndPenalties(seed, project, [
      { version: 1, marks: "0.0000" },
    ]);
    const services = makeServices();
    const submitted = await services.supervisorAssessment.submit({
      ...cmd(seed, project.supervisorId, RoleCode.PROJECT_SUPERVISOR),
      projectId: project.projectId,
      studentUserId: project.studentIds[0] as string,
      body: {
        criterion_scores: [
          {
            criterion_id: "performance",
            awarded_score: "27.0000",
            comment: null,
          },
        ],
        qualitative_feedback: "Consistent engagement and strong progress.",
        edit_reason: null,
      },
    } as never);
    expect(submitted.result_approval_status).toBe(
      "CONSOLIDATED_PENDING_APPROVAL",
    );
    const sheet = await services.monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(sheet.results[0]?.final_rounded_score).toBe("82.50");
    const outbox = await sql.query<{ payload_jsonb: unknown }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE institution_id = $1
          AND event_type = 'RESULT_CONSOLIDATION_NOTIFICATION'`,
      [seed.institutionId],
    );
    expect(outbox.rows.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(outbox.rows)).not.toContain("82.50");

    // Examiner edit after consolidation invalidates (pre-approval).
    const edited = await services.examinerAssessment.submit({
      ...cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER),
      projectId: project.projectId,
      body: {
        document_criterion_scores: [
          {
            criterion_id: "document",
            awarded_score: "30.0000",
            comment: null,
          },
        ],
        defence_criterion_scores: [
          {
            criterion_id: "defence",
            awarded_score: "20.0000",
            comment: null,
          },
        ],
        formal_examination_feedback: "Corrected formal examination feedback.",
        edit_reason: "Corrected transcription error on document score",
      },
    } as never);
    expect(edited.result_approval_status).toBe("INCOMPLETE_ASSESSMENTS");
    const invalidated = await services.monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(invalidated.readiness_status).toBe("READY_FOR_CONSOLIDATION");
    expect(invalidated.results).toHaveLength(0);

    // Coordinator refresh re-consolidates with edited scores.
    const refreshed = await services.monitoring.consolidate({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(refreshed.results[0]?.final_rounded_score).toBe("77.00");

    // Approved edit recalculates into re-approval (BR-NEW-03).
    await sql.query(
      `UPDATE projects SET result_approval_status = 'APPROVED_READY_FOR_PUBLICATION' WHERE id = $1`,
      [project.projectId],
    );
    const reEdited = await services.examinerAssessment.submit({
      ...cmd(seed, examinerId, RoleCode.PROJECT_EXAMINER),
      projectId: project.projectId,
      body: {
        document_criterion_scores: [
          {
            criterion_id: "document",
            awarded_score: "35.0000",
            comment: null,
          },
        ],
        defence_criterion_scores: [
          {
            criterion_id: "defence",
            awarded_score: "25.0000",
            comment: null,
          },
        ],
        formal_examination_feedback: "Second corrected examination feedback.",
        edit_reason: "Second correction after moderation review",
      },
    } as never);
    expect(reEdited.result_approval_status).toBe(
      "PENDING_COORDINATOR_REAPPROVAL",
    );
    const recalculated = await services.monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(recalculated.results[0]?.final_rounded_score).toBe("87.00");
    // Consolidate refresh blocked while approved-state numbers lock:
    // (here reapproval, so refresh is allowed and idempotent)
    const refresh = await services.monitoring.consolidate({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(refresh.readiness_status).toBe("PENDING_COORDINATOR_REAPPROVAL");
  });

  it("concurrent consolidation exactly-one; appointment invalidates; approved appointment blocked", async () => {
    const seed = await seedScope("AM4");
    await seedStructure(seed);
    const project = await seedProject(seed);
    await seedExaminer(seed, project.projectId, {
      doc: "30.0000",
      defence: "20.0000",
    });
    await seedSupervisorSheet(seed, project, 0, "20.0000");
    const services = makeServices();
    const [first, second] = await Promise.all([
      services.monitoring.consolidate({
        ...coordinatorCmd(seed),
        projectId: project.projectId,
      }),
      services.monitoring.consolidate({
        ...coordinatorCmd(seed),
        projectId: project.projectId,
      }),
    ]);
    expect(first.results).toHaveLength(1);
    expect(second.results).toHaveLength(1);
    const audits = await sql.query(
      `SELECT id FROM audit_logs WHERE institution_id = $1 AND action_code = 'RESULT_CONSOLIDATED'`,
      [seed.institutionId],
    );
    expect(audits.rows).toHaveLength(1);
    const rows = await sql.query(
      `SELECT id FROM consolidated_student_results WHERE project_id = $1`,
      [project.projectId],
    );
    expect(rows.rows).toHaveLength(1);

    // Appointing another examiner invalidates the consolidation.
    const extraExaminer = await seedUser(
      seed.institutionId,
      "EXAM",
      "Extra Examiner",
    );
    await sql.query(
      `INSERT INTO user_role_assignments
         (institution_id, user_id, role_code, status, assigned_by_user_id)
       VALUES ($1,$2,'PROJECT_EXAMINER','ACTIVE',$3)`,
      [seed.institutionId, extraExaminer, seed.adminId],
    );
    await services.appointments.appointExaminers({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
      body: { examiner_user_ids: [extraExaminer], panel_id: null },
    } as never);
    expect(await projectStatus(project.projectId)).toBe(
      "INCOMPLETE_ASSESSMENTS",
    );
    const sheet = await services.monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(sheet.results).toHaveLength(0);
    expect(sheet.missing.examiner_user_ids).toEqual([extraExaminer]);

    // Appointment after approval blocked.
    await sql.query(
      `UPDATE projects SET result_approval_status = 'APPROVED_READY_FOR_PUBLICATION' WHERE id = $1`,
      [project.projectId],
    );
    const another = await seedUser(seed.institutionId, "EXAM", "Late Examiner");
    await sql.query(
      `INSERT INTO user_role_assignments
         (institution_id, user_id, role_code, status, assigned_by_user_id)
       VALUES ($1,$2,'PROJECT_EXAMINER','ACTIVE',$3)`,
      [seed.institutionId, another, seed.adminId],
    );
    await expectCode(
      services.appointments.appointExaminers({
        ...coordinatorCmd(seed),
        projectId: project.projectId,
        body: { examiner_user_ids: [another], panel_id: null },
      } as never),
      "EXAMINER_APPOINTMENT_STATE_CONFLICT",
    );
  });

  it("coordinator-only visibility, cross-scope 404, CLOSED carve-out, archived programme", async () => {
    const seed = await seedScope("AM5");
    await seedStructure(seed);
    const project = await seedProject(seed);
    await seedExaminer(seed, project.projectId, {
      doc: "30.0000",
      defence: "20.0000",
    });
    await seedSupervisorSheet(seed, project, 0, "20.0000");
    const other = await seedScope("AM6");
    await seedStructure(other);
    const otherProject = await seedProject(other);
    const services = makeServices();

    // IA/PA/supervisor/examiner/student roles denied at the service.
    for (const role of [
      RoleCode.INSTITUTIONAL_ADMIN,
      RoleCode.PLATFORM_ADMIN,
      RoleCode.PROJECT_SUPERVISOR,
      RoleCode.PROJECT_EXAMINER,
      RoleCode.STUDENT,
    ]) {
      await expectCode(
        services.monitoring.monitoring({
          ...cmd(seed, seed.coordinatorId, role, seed.appointmentId),
          query: { limit: 25 },
        }),
        "OUT_OF_ASSIGNMENT_SCOPE",
      );
      await expectCode(
        services.monitoring.consolidatedSheet({
          ...cmd(seed, seed.coordinatorId, role, seed.appointmentId),
          projectId: project.projectId,
        }),
        "OUT_OF_ASSIGNMENT_SCOPE",
      );
    }
    // Cross-scope (other programme/session, same tenant) and
    // cross-tenant projects are indistinguishable 404s.
    await expectCode(
      services.monitoring.consolidatedSheet({
        ...coordinatorCmd(seed),
        projectId: otherProject.projectId,
      }),
      "RESOURCE_NOT_FOUND",
    );
    await expectCode(
      services.monitoring.consolidate({
        ...coordinatorCmd(other),
        projectId: project.projectId,
      }),
      "RESOURCE_NOT_FOUND",
    );

    // CLOSED session: consolidation writable (decision 20).
    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED' WHERE id = $1`,
      [seed.sessionId],
    );
    const sheet = await services.monitoring.consolidate({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(sheet.results[0]?.final_rounded_score).toBe("70.00");

    // Archived programme: writes blocked, reads served.
    await sql.query(
      `UPDATE programmes SET status = 'ARCHIVED' WHERE id = $1`,
      [seed.programmeId],
    );
    await expectCode(
      services.monitoring.consolidate({
        ...coordinatorCmd(seed),
        projectId: project.projectId,
      }),
      "PROGRAMME_ARCHIVED",
    );
    const read = await services.monitoring.consolidatedSheet({
      ...coordinatorCmd(seed),
      projectId: project.projectId,
    });
    expect(read.results).toHaveLength(1);
    const list = await services.monitoring.monitoring({
      ...coordinatorCmd(seed),
      query: { limit: 25 },
    });
    expect(list.aggregates.consolidated_pending_approval).toBe(1);
  });
});
