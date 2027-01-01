import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import {
  MilestoneType,
  ProjectMilestoneState,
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
import { AllocationGroupService } from "../../../modules/coordinator/allocation-group.service.js";
import { MilestoneService } from "../../../modules/coordinator/milestone.service.js";
import { SupervisorAssignmentService } from "../../../modules/coordinator/supervisor-assignment.service.js";
import { TopicProposalService } from "../../../modules/coordinator/topic-proposal.service.js";
import { WorkspaceProgressService } from "../../../modules/coordinator/workspace-progress.service.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: MilestoneService;
let allocationService: AllocationGroupService;
let topicService: TopicProposalService;
let progressService: WorkspaceProgressService;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) throw new Error("expected at least one row");
  return row;
}

let counter = 0;
function uniq(prefix: string): string {
  counter += 1;
  return `${prefix}${String(counter)}`;
}

interface Tenant {
  institutionId: string;
  adminId: string;
}

async function seedUser(
  institutionId: string,
  code: string,
  options: {
    institutionalId?: string;
    fullName?: string;
    accountStatus?: string;
  } = {},
): Promise<string> {
  const tag = uniq(code);
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, $5, FALSE, FALSE) RETURNING id`,
    [
      institutionId,
      options.institutionalId ?? `${tag}/001`,
      options.fullName ?? `User ${tag}`,
      `${tag.toLowerCase()}@example.edu`,
      options.accountStatus ?? "ACTIVE",
    ],
  );
  return firstRow(user.rows).id;
}

async function seedTenant(code: string): Promise<Tenant> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Assign Contact', $3, 'ACTIVE') RETURNING id`,
    [
      `Assign University ${code}`,
      code.slice(0, 20).toLowerCase(),
      `assign-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const adminId = await seedUser(institutionId, "ADMIN");
  return { institutionId, adminId };
}

async function seedRole(
  tenant: Tenant,
  userId: string,
  role: string,
  status = "ACTIVE",
): Promise<void> {
  await sql.query(
    `INSERT INTO user_role_assignments
       (institution_id, user_id, role_code, status, assigned_by_user_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [tenant.institutionId, userId, role, status, tenant.adminId],
  );
}

interface CoordinatorCommandBase {
  institutionId: string;
  tenantContext: TenantContext;
  actor: { userId: string; activeRole: RoleCode; ip: string };
  appointmentId: string;
  coordinatorId: string;
}

async function seedScope(
  code: string,
  options: {
    sessionStatus?: "UPCOMING" | "ACTIVE" | "CLOSED";
    programmeStatus?: "ACTIVE" | "ARCHIVED";
    appointmentStatus?: "ACTIVE" | "ARCHIVED";
  } = {},
) {
  const tenant = await seedTenant(code);
  const tag = uniq("CSC");
  const faculty = await sql.query<{ id: string }>(
    `INSERT INTO faculties (institution_id, name, code, status)
     VALUES ($1, $2, $3, 'ACTIVE') RETURNING id`,
    [tenant.institutionId, `Faculty ${tag}`, `F${tag}`.slice(0, 20)],
  );
  const department = await sql.query<{ id: string }>(
    `INSERT INTO departments (institution_id, faculty_id, name, code, status)
     VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
    [
      tenant.institutionId,
      firstRow(faculty.rows).id,
      `Department ${tag}`,
      tag.slice(0, 20),
    ],
  );
  const departmentId = firstRow(department.rows).id;
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes
       (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      tenant.institutionId,
      firstRow(faculty.rows).id,
      departmentId,
      `B.Sc. ${tag}`,
      tag.slice(0, 20),
      options.programmeStatus ?? "ACTIVE",
    ],
  );
  const programmeId = firstRow(programme.rows).id;
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [
      tenant.institutionId,
      `2026/2027-${uniq("S")}`,
      options.sessionStatus ?? "ACTIVE",
    ],
  );
  const sessionId = firstRow(session.rows).id;
  const coordinatorId = await seedUser(tenant.institutionId, "COORD");
  await seedRole(tenant, coordinatorId, "PROJECT_COORDINATOR");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status,
        appointed_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      tenant.institutionId,
      coordinatorId,
      programmeId,
      sessionId,
      options.appointmentStatus ?? "ACTIVE",
      tenant.adminId,
    ],
  );
  const appointmentId = firstRow(appointment.rows).id;
  const command: CoordinatorCommandBase = {
    coordinatorId,
    institutionId: tenant.institutionId,
    appointmentId,
    tenantContext: {
      institutionId: tenant.institutionId,
      isPlatformAdmin: false,
      activeRole: RoleCode.PROJECT_COORDINATOR,
      coordinatorAppointmentId: appointmentId,
    },
    actor: {
      userId: coordinatorId,
      activeRole: RoleCode.PROJECT_COORDINATOR,
      ip: "203.0.113.9",
    },
  };
  return { tenant, departmentId, programmeId, sessionId, command };
}

type Scope = Awaited<ReturnType<typeof seedScope>>;

async function seedRegistration(
  scope: Scope,
  matriculation: string,
): Promise<{ userId: string; registrationId: string }> {
  const userId = await seedUser(scope.tenant.institutionId, "STU", {
    institutionalId: matriculation,
    fullName: `Student ${matriculation}`,
  });
  await seedRole(scope.tenant, userId, "STUDENT");
  const registration = await sql.query<{ id: string }>(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      scope.tenant.institutionId,
      scope.programmeId,
      scope.sessionId,
      userId,
      matriculation,
      scope.command.coordinatorId,
    ],
  );
  return { userId, registrationId: firstRow(registration.rows).id };
}

async function seedSupervisor(scope: Scope): Promise<{ userId: string; recordId: string }> {
  const userId = await seedUser(scope.tenant.institutionId, "SUPER", {
    fullName: "Dr Okonkwo",
  });
  await seedRole(scope.tenant, userId, "PROJECT_SUPERVISOR");
  const record = await sql.query<{ id: string }>(
    `INSERT INTO supervisor_records
       (institution_id, user_id, primary_department_id, academic_title,
        specialization_tags, eligibility_status)
     VALUES ($1, $2, $3, 'Dr.', $4, 'AVAILABLE') RETURNING id`,
    [scope.tenant.institutionId, userId, scope.departmentId, ["databases"]],
  );
  return { userId, recordId: firstRow(record.rows).id };
}

function projectCommand(
  scope: Scope,
  userId: string,
  activeRole: RoleCode,
  projectId: string,
) {
  const isCoordinator = activeRole === RoleCode.PROJECT_COORDINATOR;
  return {
    institutionId: scope.tenant.institutionId,
    tenantContext: {
      institutionId: scope.tenant.institutionId,
      isPlatformAdmin: false,
      activeRole,
      coordinatorAppointmentId: isCoordinator
        ? scope.command.appointmentId
        : null,
    } satisfies TenantContext,
    actor: { userId, activeRole, ip: "203.0.113.9" },
    appointmentId: isCoordinator ? scope.command.appointmentId : null,
    projectId,
  };
}

function milestoneBody(
  title: string,
  deadlineUtc: string,
  extra: Record<string, unknown> = {},
) {
  return {
    title,
    description_and_requirements: `${title} deliverable requirements.`,
    milestone_type: MilestoneType.INTERIM,
    deadline_utc: deadlineUtc,
    ...extra,
  };
}

async function expectAppError(
  promise: Promise<unknown>,
  code: string,
  status: number,
  field?: string,
): Promise<void> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    expect((error as AppError).status).toBe(status);
    if (field !== undefined) {
      expect(
        (error as AppError).fieldErrors?.map((entry) => entry.field),
      ).toContain(field);
    }
    return;
  }
  throw new Error(`expected AppError ${code}`);
}

async function statesFor(projectId: string) {
  const rows = await sql.query<{
    sequence_number: number;
    progress_state: string;
    effective_deadline_utc: Date;
    is_overdue: boolean;
  }>(
    `SELECT sequence_number, progress_state, effective_deadline_utc, is_overdue
       FROM project_milestone_states WHERE project_id = $1
      ORDER BY sequence_number`,
    [projectId],
  );
  return rows.rows;
}

async function seedStorageObject(
  scope: Scope,
  projectId: string,
  uploaderId: string,
  category: string,
  fileName: string,
): Promise<string> {
  const tag = uniq("OBJ");
  const row = await sql.query<{ id: string }>(
    `INSERT INTO storage_objects
       (institution_id, project_id, uploaded_by_user_id, document_category,
        storage_bucket, storage_object_key, sanitized_file_name,
        validated_extension, validated_mime_type, file_size_bytes,
        sha256_checksum, malware_scan_status, encryption_key_ref,
        upload_idempotency_token, is_immutable_formal_version)
     VALUES ($1,$2,$3,$4,'test-bucket',$5,$6,'pdf','application/pdf',1024,
             $7,'CLEAN','test-key',$8,TRUE) RETURNING id`,
    [
      scope.tenant.institutionId,
      projectId,
      uploaderId,
      category,
      `institutions/${scope.tenant.institutionId}/projects/${projectId}/documents/${tag}`,
      fileName,
      "a".repeat(64),
      `token-${tag}`,
    ],
  );
  return firstRow(row.rows).id;
}

async function seedVersion(
  scope: Scope,
  input: {
    projectId: string;
    milestoneId: string;
    submittedBy: string;
    fileName: string;
    isLate?: boolean;
    reviewDecision?: string;
  },
): Promise<string> {
  const state = await sql.query<{ id: string; effective_deadline_utc: Date }>(
    `SELECT id, effective_deadline_utc FROM project_milestone_states
      WHERE project_id = $1 AND milestone_id = $2`,
    [input.projectId, input.milestoneId],
  );
  const stateRow = firstRow(state.rows);
  const objectId = await seedStorageObject(
    scope,
    input.projectId,
    input.submittedBy,
    "MILESTONE_SUBMISSION",
    input.fileName,
  );
  const tag = uniq("VER");
  const version = await sql.query<{ id: string }>(
    `INSERT INTO submission_versions
       (institution_id, project_id, milestone_id, project_milestone_state_id,
        version_number, storage_object_id, submitted_by_user_id,
        submission_notes, effective_deadline_at_receipt, is_late,
        late_duration_minutes, late_duration_days_ceil, review_decision,
        idempotency_upload_token)
     VALUES ($1,$2,$3,$4,1,$5,$6,'Please review chapter one.',$7,$8,$9,$10,$11,$12)
     RETURNING id`,
    [
      scope.tenant.institutionId,
      input.projectId,
      input.milestoneId,
      stateRow.id,
      objectId,
      input.submittedBy,
      stateRow.effective_deadline_utc,
      input.isLate ?? false,
      input.isLate ? 1440 : 0,
      input.isLate ? 1 : 0,
      input.reviewDecision ?? "PENDING",
      `version-token-${tag}`,
    ],
  );
  await sql.query(
    `UPDATE project_milestone_states
        SET progress_state = 'SUBMITTED_AWAITING_REVIEW',
            latest_version_number = 1, is_overdue = FALSE
      WHERE id = $1`,
    [stateRow.id],
  );
  return firstRow(version.rows).id;
}

async function assignSupervisorRow(
  scope: Scope,
  projectId: string,
  supervisor: { userId: string; recordId: string },
): Promise<void> {
  await sql.query(
    `INSERT INTO project_supervision_history
       (institution_id, programme_id, academic_session_id, project_id,
        supervisor_user_id, supervisor_record_id, assignment_status,
        assigned_by_coordinator_id)
     VALUES ($1,$2,$3,$4,$5,$6,'ACTIVE',$7)`,
    [
      scope.tenant.institutionId,
      scope.programmeId,
      scope.sessionId,
      projectId,
      supervisor.userId,
      supervisor.recordId,
      scope.command.coordinatorId,
    ],
  );
  // History row is authoritative for access (SEC-12); the denormalised
  // current_supervisor_user_id sync is F-24's job and BR-05-triggered.
}

async function submitAndApproveTopic(
  scope: Scope,
  projectId: string,
  submitterId: string,
  supervisorId: string,
  title: string,
): Promise<void> {
  const proposal = await topicService.submitProposal({
    ...projectCommand(scope, submitterId, RoleCode.STUDENT, projectId),
    body: {
      proposed_title: title,
      problem_statement:
        "Final-year students struggle to track project milestones across fragmented departmental processes and paper records.",
      objectives:
        "Design, implement and evaluate a system that makes milestone tracking transparent for students and supervisors.",
      methodology:
        "Iterative prototyping with structured evaluation by final-year students and supervisors.",
      keywords: ["milestones"],
    },
  });
  await topicService.decideProposal({
    ...projectCommand(scope, supervisorId, RoleCode.PROJECT_SUPERVISOR, projectId),
    proposalId: proposal.id,
    body: { decision: "APPROVE" },
  });
}

function dashboardCommand(scope: Scope, userId: string, query: Record<string, unknown> = {}) {
  return {
    institutionId: scope.tenant.institutionId,
    tenantContext: {
      institutionId: scope.tenant.institutionId,
      isPlatformAdmin: false,
      activeRole: RoleCode.PROJECT_SUPERVISOR,
      coordinatorAppointmentId: null,
    } satisfies TenantContext,
    actor: { userId, activeRole: RoleCode.PROJECT_SUPERVISOR, ip: "203.0.113.9" },
    query: { limit: 25, ...query },
  };
}

beforeAll(async () => {
  container = await new GenericContainer("postgres:16")
    .withEnvironment({ POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_DB })
    .withExposedPorts(5432)
    .withWaitStrategy(
      Wait.forLogMessage(/database system is ready to accept connections/, 2),
    )
    .start();
  const connectionString = `postgresql://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${container.getHost()}:${String(
    container.getMappedPort(5432),
  )}/${POSTGRES_DB}`;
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
  const runInTenantTransaction: typeof withTenantTransaction = (
    context,
    handler,
    options,
  ) => withTenantTransaction(context, handler, { client: db, ...options });
  const dependencies = {
    prisma: db,
    runInTenantTransaction,
    auditWriter: { appendAuditRecord },
    payloadCipher: new PayloadCipher(TEST_CIPHER_KEY),
  };
  service = new MilestoneService({ dependencies });
  allocationService = new AllocationGroupService({ dependencies });
  topicService = new TopicProposalService({ dependencies });
  progressService = new WorkspaceProgressService({ dependencies });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("workspace and progress read models (F-28/F-31/F-36/F-38)", () => {
  it("serves student workspace, redacts coordinator, denies cross-student/IA/former supervisor (AC-F28-01/03)", async () => {
    const scope = await seedScope("WP1");
    const m1 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 1", "2026-12-15T23:59:00+01:00"),
    });
    await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 2", "2027-03-15T23:59:00+01:00"),
    });
    await service.updateProgrammeGuidelines({
      ...scope.command,
      body: { project_guidelines_markdown: "# Guidelines\nSubmit PDF." },
    });
    const student = await seedRegistration(scope, "CSC/WP1");
    const other = await seedRegistration(scope, "CSC/WP2");
    const alloc = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: student.registrationId },
    });
    const supervisor = await seedSupervisor(scope);
    await assignSupervisorRow(scope, alloc.project_id, supervisor);
    await submitAndApproveTopic(
      scope,
      alloc.project_id,
      student.userId,
      supervisor.userId,
      "Workspace Progress Tracking For Final Year Projects",
    );
    await seedVersion(scope, {
      projectId: alloc.project_id,
      milestoneId: m1.milestone_id,
      submittedBy: student.userId,
      fileName: "chapter-one.pdf",
      isLate: true,
    });

    const workspace = await progressService.getProjectWorkspace(
      projectCommand(scope, student.userId, RoleCode.STUDENT, alloc.project_id),
    );
    expect(workspace.topic.status).toBe("APPROVED");
    expect(workspace.topic.approved_topic_title).toContain("Workspace Progress");
    expect(workspace.project_guidelines_markdown).toContain("Guidelines");
    expect(workspace.assigned_supervisor?.full_name).toBe("Dr Okonkwo");
    expect(workspace.viewer.can_submit_formally).toBe(true);
    expect(workspace.progress).toMatchObject({
      total_milestones: 2,
      approved_milestones: 0,
      current_milestone_sequence: 1,
      pending_review_count: 1,
    });
    expect(workspace.milestones[0]).toMatchObject({
      state: "SUBMITTED_AWAITING_REVIEW",
      deadline_indicator: "SUBMITTED_LATE",
      formal_submission_status: "SUBMITTED_AWAITING_REVIEW",
      institution_timezone: "Africa/Lagos",
    });
    expect(workspace.milestones[0]?.latest_version?.file_name).toBe(
      "chapter-one.pdf",
    );
    expect(workspace.milestones[0]?.latest_version?.download_path).toContain(
      "/download",
    );
    expect(workspace.milestones[1]?.formal_submission_status).toBe(
      "NOT_YET_FORMALLY_SUBMITTED",
    );
    expect(workspace.defence_schedule).toBeNull();
    expect(workspace.published_result).toBeNull();
    expect(workspace.pending_actions).toContain("SUBMISSION_AWAITING_REVIEW");

    // Coordinator: same payload, metadata-only (decision 6).
    const coordinatorView = await progressService.getProjectWorkspace(
      projectCommand(
        scope,
        scope.command.coordinatorId,
        RoleCode.PROJECT_COORDINATOR,
        alloc.project_id,
      ),
    );
    expect(coordinatorView.viewer.metadata_only).toBe(true);
    expect(coordinatorView.topic.approved_topic_title).toBeNull();
    expect(coordinatorView.topic.proposed_title).toBeNull();
    expect(coordinatorView.students[0]?.email).toBeNull();
    expect(coordinatorView.milestones[0]?.latest_version?.file_name).toBeNull();
    expect(
      coordinatorView.milestones[0]?.latest_version?.download_path,
    ).toBeNull();
    expect(
      coordinatorView.milestones[0]?.latest_version?.submission_notes,
    ).toBeNull();
    expect(coordinatorView.milestones[0]?.state).toBe(
      "SUBMITTED_AWAITING_REVIEW",
    );

    await expectAppError(
      progressService.getProjectWorkspace(
        projectCommand(scope, other.userId, RoleCode.STUDENT, alloc.project_id),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    await expectAppError(
      progressService.getProjectWorkspace(
        projectCommand(
          scope,
          scope.tenant.adminId,
          RoleCode.INSTITUTIONAL_ADMIN,
          alloc.project_id,
        ),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    // Reassignment revokes former supervisor immediately.
    const replacement = await seedSupervisor(scope);
    await sql.query(
      `UPDATE project_supervision_history
          SET assignment_status = 'REASSIGNED_HISTORICAL', ended_at = NOW()
        WHERE project_id = $1 AND assignment_status = 'ACTIVE'`,
      [alloc.project_id],
    );
    await assignSupervisorRow(scope, alloc.project_id, replacement);
    await expectAppError(
      progressService.getProjectWorkspace(
        projectCommand(
          scope,
          supervisor.userId,
          RoleCode.PROJECT_SUPERVISOR,
          alloc.project_id,
        ),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    const replacementView = await progressService.getProjectWorkspace(
      projectCommand(
        scope,
        replacement.userId,
        RoleCode.PROJECT_SUPERVISOR,
        alloc.project_id,
      ),
    );
    expect(replacementView.viewer.relationship).toBe("ASSIGNED_SUPERVISOR");
  });

  it("group ledger distinguishes shared drafts from formal submissions; dashboard + monitoring filter (AC-F31-02, AC-F36-01/02, AC-F38-01/02)", async () => {
    const scope = await seedScope("WP2");
    const m1 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 1", "2027-02-01T23:59:00+01:00"),
    });
    const m2 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 2", "2027-03-15T23:59:00+01:00"),
    });
    const a = await seedRegistration(scope, "CSC/G01");
    const b = await seedRegistration(scope, "CSC/G02");
    const c = await seedRegistration(scope, "CSC/G03");
    const outsider = await seedRegistration(scope, "CSC/G04");
    const group = await allocationService.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-01",
        member_student_registration_ids: [
          a.registrationId,
          b.registrationId,
          c.registrationId,
        ],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });
    const supervisor = await seedSupervisor(scope);
    await assignSupervisorRow(scope, group.project_id, supervisor);
    await submitAndApproveTopic(
      scope,
      group.project_id,
      a.userId,
      supervisor.userId,
      "Group Workspace Collaboration For Final Year Projects",
    );
    // Milestone 1 formally submitted by designated submitter A.
    await seedVersion(scope, {
      projectId: group.project_id,
      milestoneId: m1.milestone_id,
      submittedBy: a.userId,
      fileName: "group-chapter-one.pdf",
    });
    // Milestone 2 only a shared draft by non-submitter B.
    const draftObjectId = await seedStorageObject(
      scope,
      group.project_id,
      b.userId,
      "SHARED_GROUP_WORKING_DOC",
      "draft-chapter-two.docx",
    );
    await sql.query(
      `INSERT INTO shared_group_documents
         (institution_id, group_id, project_id, document_title,
          target_milestone_id, current_revision_number,
          latest_storage_object_id, last_uploaded_by_user_id, status)
       VALUES ($1,$2,$3,'Draft Chapter Two',$4,2,$5,$6,'ACTIVE')`,
      [
        scope.tenant.institutionId,
        group.id,
        group.project_id,
        m2.milestone_id,
        draftObjectId,
        b.userId,
      ],
    );
    // Extension pending supervisor recommendation.
    await sql.query(
      `INSERT INTO deadline_extension_requests
         (institution_id, programme_id, academic_session_id, project_id,
          milestone_id, original_effective_deadline_utc,
          requested_new_deadline_utc, student_reason, requested_by_user_id,
          status)
       VALUES ($1,$2,$3,$4,$5,'2027-03-15T22:59:00Z','2027-03-22T22:59:00Z',
               'Laboratory access was unavailable for two weeks.',$6,
               'PENDING_SUPERVISOR_RECOMMENDATION')`,
      [
        scope.tenant.institutionId,
        scope.programmeId,
        scope.sessionId,
        group.project_id,
        m2.milestone_id,
        b.userId,
      ],
    );
    // Second project in scope stuck at Milestone 2 revisions requested
    // for the coordinator bottleneck filter.
    const d = await seedRegistration(scope, "CSC/G05");
    const alloc2 = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: d.registrationId },
    });
    await sql.query(
      `UPDATE project_milestone_states SET progress_state = 'APPROVED'
        WHERE project_id = $1 AND sequence_number = 1`,
      [alloc2.project_id],
    );
    await sql.query(
      `UPDATE project_milestone_states
          SET progress_state = 'REVISIONS_REQUESTED'
        WHERE project_id = $1 AND sequence_number = 2`,
      [alloc2.project_id],
    );

    // Non-submitter member C sees formal status + submitter identity.
    const memberView = await progressService.getProjectWorkspace(
      projectCommand(scope, c.userId, RoleCode.STUDENT, group.project_id),
    );
    expect(memberView.group_code).toBe("CSC-GRP-01");
    expect(memberView.students).toHaveLength(3);
    expect(memberView.viewer.can_submit_formally).toBe(false);
    expect(memberView.submission_ledger[0]).toMatchObject({
      formal_submission_status: "SUBMITTED_AWAITING_REVIEW",
    });
    expect(
      memberView.submission_ledger[0]?.latest_version?.submitted_by_user_id,
    ).toBe(a.userId);
    expect(memberView.submission_ledger[1]?.formal_submission_status).toBe(
      "NOT_YET_FORMALLY_SUBMITTED",
    );
    expect(
      memberView.submission_ledger[1]?.shared_drafts.shared_document_count,
    ).toBe(1);
    expect(
      memberView.submission_ledger[1]?.shared_drafts.latest?.document_title,
    ).toBe("Draft Chapter Two");
    expect(memberView.pending_actions).toContain("EXTENSION_REQUEST_PENDING");

    await expectAppError(
      progressService.getProjectWorkspace(
        projectCommand(scope, outsider.userId, RoleCode.STUDENT, group.project_id),
      ),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    // Supervisor dashboard: only assigned project, pending filters work.
    const dashboard = await progressService.listSupervisorDashboardProjects(
      dashboardCommand(scope, supervisor.userId) as never,
    );
    expect(dashboard.total_assigned_projects).toBe(1);
    expect(dashboard.items[0]?.project_id).toBe(group.project_id);
    expect(dashboard.items[0]?.pending_actions).toContain(
      "SUBMISSION_AWAITING_REVIEW",
    );
    expect(dashboard.items[0]?.pending_actions).toContain(
      "EXTENSION_REQUEST_PENDING",
    );
    expect(dashboard.items[0]?.progress.pending_extension_count).toBe(1);
    const filteredOut = await progressService.listSupervisorDashboardProjects(
      dashboardCommand(scope, supervisor.userId, {
        pending_action: "OVERDUE_SUBMISSION",
      }) as never,
    );
    expect(filteredOut.items).toHaveLength(0);
    const unassigned = await seedSupervisor(scope);
    const emptyDashboard =
      await progressService.listSupervisorDashboardProjects(
        dashboardCommand(scope, unassigned.userId) as never,
      );
    expect(emptyDashboard.items).toHaveLength(0);
    await expectAppError(
      progressService.listSupervisorDashboardProjects({
        ...dashboardCommand(scope, a.userId),
        actor: { userId: a.userId, activeRole: RoleCode.STUDENT, ip: null },
      } as never),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    // Coordinator monitoring: aggregates + bottleneck filter, metadata only.
    const monitoring = await progressService.coordinatorProgressMonitoring({
      ...scope.command,
      query: { limit: 25 },
    });
    expect(monitoring.aggregates.total_projects).toBe(2);
    expect(monitoring.aggregates.group_projects).toBe(1);
    expect(monitoring.aggregates.milestones[1]?.state_counts.REVISIONS_REQUESTED).toBe(1);
    const groupRow = monitoring.items.find(
      (item) => item.project_id === group.project_id,
    );
    expect(groupRow?.approved_topic_title).toBeNull();
    expect(groupRow?.students[0]?.email).toBeNull();
    expect(groupRow?.milestones[0]?.latest_version?.file_name).toBeNull();

    const bottleneck = await progressService.coordinatorProgressMonitoring({
      ...scope.command,
      query: {
        limit: 25,
        milestone_sequence: 2,
        progress_state: ProjectMilestoneState.REVISIONS_REQUESTED,
      },
    });
    expect(bottleneck.items.map((item) => item.project_id)).toEqual([
      alloc2.project_id,
    ]);
    expect(bottleneck.filtered_total).toBe(1);
    // Aggregates stay scope-wide under filtering.
    expect(bottleneck.aggregates.total_projects).toBe(2);
  });
});
