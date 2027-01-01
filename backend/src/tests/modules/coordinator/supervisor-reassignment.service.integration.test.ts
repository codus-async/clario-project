import { readdir, readFile } from "node:fs/promises";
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
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import { AllocationGroupService } from "../../../modules/coordinator/allocation-group.service.js";
import { CohortStudentService } from "../../../modules/coordinator/cohort-student.service.js";
import { SupervisorAssignmentService } from "../../../modules/coordinator/supervisor-assignment.service.js";
import { TopicProposalService } from "../../../modules/coordinator/topic-proposal.service.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: SupervisorAssignmentService;
let allocationService: AllocationGroupService;
let topicService: TopicProposalService;
let cohortService: CohortStudentService;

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

async function seedSupervisorRecord(
  scope: Scope,
  options: {
    eligibility?: string;
    accountStatus?: string;
    roleStatus?: string;
    fullName?: string;
    tags?: string[];
  } = {},
): Promise<{ userId: string; recordId: string }> {
  const userId = await seedUser(scope.tenant.institutionId, "SUPER", {
    fullName: options.fullName ?? "Dr Okonkwo",
    ...(options.accountStatus !== undefined
      ? { accountStatus: options.accountStatus }
      : {}),
  });
  await seedRole(
    scope.tenant,
    userId,
    "PROJECT_SUPERVISOR",
    options.roleStatus ?? "ACTIVE",
  );
  const record = await sql.query<{ id: string }>(
    `INSERT INTO supervisor_records
       (institution_id, user_id, primary_department_id, academic_title,
        specialization_tags, eligibility_status)
     VALUES ($1, $2, $3, 'Dr.', $4, $5) RETURNING id`,
    [
      scope.tenant.institutionId,
      userId,
      scope.departmentId,
      options.tags ?? ["databases"],
      options.eligibility ?? "AVAILABLE",
    ],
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

function proposalBody(title: string) {
  return {
    proposed_title: title,
    problem_statement:
      "Final-year students struggle to track project milestones across fragmented departmental processes and paper records.",
    objectives:
      "Design, implement and evaluate a system that makes milestone tracking transparent for students and supervisors.",
    methodology:
      "Iterative prototyping with structured evaluation by final-year students and supervisors.",
    keywords: ["milestones"],
  };
}

/** Individual project with a submitted proposal, ready for assignment. */
async function seedReadyIndividual(scope: Scope, matriculation: string) {
  const student = await seedRegistration(scope, matriculation);
  const alloc = await allocationService.allocateIndividual({
    ...scope.command,
    body: { student_registration_id: student.registrationId },
  });
  const proposal = await topicService.submitProposal({
    ...projectCommand(scope, student.userId, RoleCode.STUDENT, alloc.project_id),
    body: proposalBody(`Topic For ${matriculation} Project Work`),
  });
  return { student, projectId: alloc.project_id, proposalId: proposal.id };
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
  expect(migrations.length).toBeGreaterThanOrEqual(8);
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
  service = new SupervisorAssignmentService({ dependencies });
  allocationService = new AllocationGroupService({ dependencies });
  topicService = new TopicProposalService({ dependencies });
  cohortService = new CohortStudentService({ dependencies });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

const REASON = "Supervisor A on sabbatical leave";

/** Ready individual project with supervisor A assigned (F-24). */
async function seedAssigned(scope: Scope, matriculation: string) {
  const a = await seedSupervisorRecord(scope, { fullName: "Dr Alpha" });
  const ready = await seedReadyIndividual(scope, matriculation);
  await service.assignSupervisor({
    ...scope.command,
    body: {
      project_ids: [ready.projectId],
      supervisor_record_id: a.recordId,
    },
  });
  return { a, ...ready };
}

function reassign(
  scope: Scope,
  projectId: string,
  recordId: string,
  reason: string = REASON,
) {
  return service.reassignSupervisor({
    ...scope.command,
    projectId,
    body: { supervisor_record_id: recordId, reason },
  });
}

async function historyRows(projectId: string) {
  const rows = await sql.query<{
    supervisor_user_id: string;
    supervisor_record_id: string;
    assignment_status: string;
    ended_at: Date | null;
    ended_by_coordinator_id: string | null;
    reassignment_reason: string | null;
  }>(
    `SELECT supervisor_user_id, supervisor_record_id, assignment_status,
            ended_at, ended_by_coordinator_id, reassignment_reason
       FROM project_supervision_history WHERE project_id = $1
       ORDER BY assigned_at ASC, id ASC`,
    [projectId],
  );
  return rows.rows;
}

describe("supervisor reassignment (F-27, FR-084/FR-085, AC-F27-01/02)", () => {
  it("AC-F27-01: handover preserves approval, revokes former access immediately", async () => {
    const scope = await seedScope("REA1");
    const { a, student, projectId, proposalId } = await seedAssigned(
      scope,
      "CSC/501",
    );
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });

    // Supervisor A approves the topic (BR-10 approval to preserve).
    const decided = await topicService.decideProposal({
      ...projectCommand(scope, a.userId, RoleCode.PROJECT_SUPERVISOR, projectId),
      proposalId,
      body: { decision: "APPROVE" },
    });
    expect(decided.status).toBe("APPROVED");
    const before = await sql.query<{
      lifecycle_status: string;
      approved_topic_title: string | null;
    }>(
      `SELECT lifecycle_status, approved_topic_title FROM projects WHERE id = $1`,
      [projectId],
    );
    expect(before.rows[0]?.lifecycle_status).toBe("ACTIVE_SUPERVISION");
    expect(before.rows[0]?.approved_topic_title).toContain("Topic For CSC/501");

    const result = await reassign(scope, projectId, b.recordId);
    expect(result).toMatchObject({
      project_id: projectId,
      project_type: "INDIVIDUAL",
      lifecycle_status: "ACTIVE_SUPERVISION",
      previous_supervisor_record_id: a.recordId,
      previous_supervisor_user_id: a.userId,
      previous_supervisor_full_name: "Dr Alpha",
      supervisor_record_id: b.recordId,
      supervisor_user_id: b.userId,
      supervisor_full_name: "Dr Beta",
      topic_proposal_id: proposalId,
      topic_status: "APPROVED",
      active_assigned_projects_count: 1,
    });
    expect(JSON.stringify(result)).not.toContain(REASON);
    expect(JSON.stringify(result)).not.toContain("Topic For");

    // History: both supervisors retained (AC-F27-02), former row closed
    // with ended_at/by/reason.
    const history = await historyRows(projectId);
    expect(history).toHaveLength(2);
    expect(history[0]).toMatchObject({
      supervisor_user_id: a.userId,
      assignment_status: "REASSIGNED_HISTORICAL",
      ended_by_coordinator_id: scope.command.coordinatorId,
      reassignment_reason: REASON,
    });
    expect(history[0]?.ended_at).not.toBeNull();
    expect(history[1]).toMatchObject({
      supervisor_user_id: b.userId,
      assignment_status: "ACTIVE",
      ended_at: null,
      reassignment_reason: null,
    });

    // Project sync + approval/topic preserved (BR-10).
    const project = await sql.query<{
      current_supervisor_user_id: string | null;
      lifecycle_status: string;
      approved_topic_title: string | null;
    }>(
      `SELECT current_supervisor_user_id, lifecycle_status, approved_topic_title
         FROM projects WHERE id = $1`,
      [projectId],
    );
    expect(project.rows[0]?.current_supervisor_user_id).toBe(b.userId);
    expect(project.rows[0]?.lifecycle_status).toBe("ACTIVE_SUPERVISION");
    expect(project.rows[0]?.approved_topic_title).toBe(
      before.rows[0]?.approved_topic_title,
    );
    const proposal = await sql.query<{ status: string }>(
      `SELECT status FROM topic_proposals WHERE id = $1`,
      [proposalId],
    );
    expect(proposal.rows[0]?.status).toBe("APPROVED");

    // Former supervisor access revoked immediately (SEC-12); new
    // supervisor and student retain access.
    await expectAppError(
      topicService.listProposals({
        ...projectCommand(scope, a.userId, RoleCode.PROJECT_SUPERVISOR, projectId),
        query: { limit: 10 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    const bView = await topicService.listProposals({
      ...projectCommand(scope, b.userId, RoleCode.PROJECT_SUPERVISOR, projectId),
      query: { limit: 10 },
    });
    expect(bView.items).toHaveLength(1);
    expect(student.userId).toBeTruthy();

    // Notifications: new + former + student, summary only.
    const events = await sql.query<{
      payload_jsonb: Record<string, unknown>;
    }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE event_type = 'SUPERVISOR_REASSIGNMENT_NOTIFICATION'
          AND aggregate_id = $1`,
      [projectId],
    );
    expect(events.rows).toHaveLength(3);
    expect(
      events.rows.map((row) => row.payload_jsonb["recipient_kind"]).sort(),
    ).toEqual(["FORMER_SUPERVISOR", "NEW_SUPERVISOR", "STUDENT"]);
    const payloadText = JSON.stringify(events.rows);
    expect(payloadText).not.toContain("Topic For");
    expect(payloadText).not.toContain(REASON);

    // Audit: justification carries the reason; snapshots IDs/status only.
    const audits = await sql.query<{
      justification_reason: string | null;
      previous_state_jsonb: unknown;
      resulting_state_jsonb: unknown;
      is_confidential_academic_payload: boolean;
    }>(
      `SELECT justification_reason, previous_state_jsonb, resulting_state_jsonb,
              is_confidential_academic_payload
         FROM audit_logs
        WHERE action_code = 'SUPERVISOR_REASSIGNED' AND project_id = $1`,
      [projectId],
    );
    expect(audits.rows).toHaveLength(1);
    expect(audits.rows[0]?.justification_reason).toBe(REASON);
    expect(audits.rows[0]?.is_confidential_academic_payload).toBe(true);
    const auditText = JSON.stringify([
      audits.rows[0]?.previous_state_jsonb,
      audits.rows[0]?.resulting_state_jsonb,
    ]);
    expect(auditText).not.toContain("Topic For");
    expect(auditText).toContain(b.recordId);

    // AC-F27-02: neither former nor current supervisor can be appointed
    // examiner — DB trigger backstop over retained history.
    for (const supervisorUserId of [a.userId, b.userId]) {
      await expect(
        sql.query(
          `INSERT INTO examiner_appointments
             (institution_id, programme_id, academic_session_id, project_id,
              examiner_user_id, appointed_by_coordinator_id)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            scope.tenant.institutionId,
            scope.programmeId,
            scope.sessionId,
            projectId,
            supervisorUserId,
            scope.command.coordinatorId,
          ],
        ),
      ).rejects.toThrow(/CONFLICT_OF_INTEREST_VIOLATION/);
    }
  });

  it("under-review proposal stays under review; new supervisor decides", async () => {
    const scope = await seedScope("REA2");
    const { a, projectId, proposalId } = await seedAssigned(scope, "CSC/502");
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });

    const result = await reassign(scope, projectId, b.recordId);
    expect(result.topic_status).toBe("UNDER_SUPERVISOR_REVIEW");
    expect(result.lifecycle_status).toBe("TOPIC_PROPOSAL");

    await expectAppError(
      topicService.decideProposal({
        ...projectCommand(scope, a.userId, RoleCode.PROJECT_SUPERVISOR, projectId),
        proposalId,
        body: { decision: "APPROVE" },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    const decided = await topicService.decideProposal({
      ...projectCommand(scope, b.userId, RoleCode.PROJECT_SUPERVISOR, projectId),
      proposalId,
      body: { decision: "APPROVE" },
    });
    expect(decided.status).toBe("APPROVED");
  });

  it("group project: every student notified", async () => {
    const scope = await seedScope("REA3");
    const a = await seedSupervisorRecord(scope, { fullName: "Dr Alpha" });
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });
    const g1 = await seedRegistration(scope, "CSC/503");
    const g2 = await seedRegistration(scope, "CSC/504");
    const group = await allocationService.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-REA",
        member_student_registration_ids: [g1.registrationId, g2.registrationId],
        designated_submitter_registration_ids: [g1.registrationId],
      },
    });
    await topicService.submitProposal({
      ...projectCommand(scope, g1.userId, RoleCode.STUDENT, group.project_id),
      body: proposalBody("Group Topic For Supervisor Reassignment"),
    });
    await service.assignSupervisor({
      ...scope.command,
      body: {
        project_ids: [group.project_id],
        supervisor_record_id: a.recordId,
      },
    });
    const result = await reassign(scope, group.project_id, b.recordId);
    expect(result.project_type).toBe("GROUP");
    const events = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM transactional_outbox_events
        WHERE event_type = 'SUPERVISOR_REASSIGNMENT_NOTIFICATION'
          AND aggregate_id = $1`,
      [group.project_id],
    );
    // new + former + 2 students
    expect(events.rows[0]?.count).toBe("4");
  });

  it("A→B→A re-reassignment allowed; history accumulates (decision 12)", async () => {
    const scope = await seedScope("REA4");
    const { a, projectId } = await seedAssigned(scope, "CSC/505");
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });
    await reassign(scope, projectId, b.recordId);
    const back = await reassign(
      scope,
      projectId,
      a.recordId,
      "Supervisor A returned from sabbatical",
    );
    expect(back.supervisor_user_id).toBe(a.userId);
    expect(back.previous_supervisor_user_id).toBe(b.userId);
    const history = await historyRows(projectId);
    expect(history.map((row) => row.assignment_status)).toEqual([
      "REASSIGNED_HISTORICAL",
      "REASSIGNED_HISTORICAL",
      "ACTIVE",
    ]);
    expect(history.map((row) => row.supervisor_user_id)).toEqual([
      a.userId,
      b.userId,
      a.userId,
    ]);
  });

  it("gates: unassigned, same, unavailable/inactive/role-less/foreign, cross-scope 404", async () => {
    const scope = await seedScope("REA5");
    const { a, projectId } = await seedAssigned(scope, "CSC/506");
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });

    // No ACTIVE supervisor → use F-24.
    const unassigned = await seedReadyIndividual(scope, "CSC/507");
    await expectAppError(
      reassign(scope, unassigned.projectId, b.recordId),
      "VALIDATION_ERROR",
      400,
      "project_id",
    );
    // Same supervisor.
    await expectAppError(
      reassign(scope, projectId, a.recordId),
      "VALIDATION_ERROR",
      400,
      "supervisor_record_id",
    );
    // Ineligible new supervisors mirror the F-24 selector gates.
    for (const bad of [
      await seedSupervisorRecord(scope, {
        eligibility: "UNAVAILABLE_ON_LEAVE",
        fullName: "Dr Leave",
      }),
      await seedSupervisorRecord(scope, {
        eligibility: "INACTIVE",
        fullName: "Dr Inactive",
      }),
      await seedSupervisorRecord(scope, {
        accountStatus: "DEACTIVATED",
        fullName: "Dr Gone",
      }),
      await seedSupervisorRecord(scope, {
        roleStatus: "ARCHIVED",
        fullName: "Dr Roleless",
      }),
    ]) {
      await expectAppError(
        reassign(scope, projectId, bad.recordId),
        "VALIDATION_ERROR",
        400,
        "supervisor_record_id",
      );
    }
    const foreign = await seedScope("REA5F");
    const foreignSupervisor = await seedSupervisorRecord(foreign);
    await expectAppError(
      reassign(scope, projectId, foreignSupervisor.recordId),
      "VALIDATION_ERROR",
      400,
      "supervisor_record_id",
    );
    // Cross-scope / cross-tenant / nonexistent project → 404.
    const foreignAssigned = await seedAssigned(foreign, "CSC/508");
    await expectAppError(
      reassign(scope, foreignAssigned.projectId, b.recordId),
      "RESOURCE_NOT_FOUND",
      404,
    );
    await expectAppError(
      reassign(scope, "0192f3c4-7a1b-7c2d-8e3f-4a5b6c7d8e99", b.recordId),
      "RESOURCE_NOT_FOUND",
      404,
    );
    // Nothing was written by the denied attempts.
    expect(await historyRows(projectId)).toHaveLength(1);
  });

  it("FR-162: reassigning to a sitting examiner blocked (BR-16)", async () => {
    const scope = await seedScope("REA6");
    const { projectId } = await seedAssigned(scope, "CSC/509");
    const examiner = await seedSupervisorRecord(scope, {
      fullName: "Dr Examiner",
    });
    await sql.query(
      `INSERT INTO examiner_appointments
         (institution_id, programme_id, academic_session_id, project_id,
          examiner_user_id, appointed_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        scope.tenant.institutionId,
        scope.programmeId,
        scope.sessionId,
        projectId,
        examiner.userId,
        scope.command.coordinatorId,
      ],
    );
    await expectAppError(
      reassign(scope, projectId, examiner.recordId),
      "BR_16_EXAMINER_SUPERVISOR_CONFLICT",
      409,
    );
    // Removing the examiner appointment unblocks reassignment.
    await sql.query(
      `UPDATE examiner_appointments SET status = 'REMOVED',
         removed_at = now(), removal_reason = 'Panel reshuffle'
       WHERE project_id = $1 AND examiner_user_id = $2`,
      [projectId, examiner.userId],
    );
    const result = await reassign(scope, projectId, examiner.recordId);
    expect(result.supervisor_user_id).toBe(examiner.userId);
  });

  it("results-published block (decision 12)", async () => {
    const scope = await seedScope("REA7");
    const { projectId } = await seedAssigned(scope, "CSC/510");
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });
    await sql.query(
      `UPDATE projects SET lifecycle_status = 'RESULTS_PUBLISHED',
         result_approval_status = 'PUBLISHED', published_at = now(),
         published_by_coordinator_id = $2
       WHERE id = $1`,
      [projectId, scope.command.coordinatorId],
    );
    await expectAppError(
      reassign(scope, projectId, b.recordId),
      "VALIDATION_ERROR",
      400,
      "project_id",
    );
    expect(await historyRows(projectId)).toHaveLength(1);
  });

  it("concurrent reassignment to the same supervisor yields exactly one success", async () => {
    const scope = await seedScope("REA8");
    const { projectId } = await seedAssigned(scope, "CSC/511");
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });
    const results = await Promise.allSettled([
      reassign(scope, projectId, b.recordId),
      reassign(scope, projectId, b.recordId),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const history = await historyRows(projectId);
    expect(history).toHaveLength(2);
    expect(
      history.filter((row) => row.assignment_status === "ACTIVE"),
    ).toHaveLength(1);
  });

  it("closed session / archived programme / revoked appointment deny writes", async () => {
    async function seedDirect(scope: Scope) {
      const a = await seedSupervisorRecord(scope, { fullName: "Dr Alpha" });
      const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });
      const project = await sql.query<{ id: string }>(
        `INSERT INTO projects
           (institution_id, programme_id, academic_session_id, project_type,
            current_supervisor_user_id)
         VALUES ($1, $2, $3, 'INDIVIDUAL', $4) RETURNING id`,
        [
          scope.tenant.institutionId,
          scope.programmeId,
          scope.sessionId,
          a.userId,
        ],
      );
      const projectId = firstRow(project.rows).id;
      await sql.query(
        `INSERT INTO project_supervision_history
           (institution_id, programme_id, academic_session_id, project_id,
            supervisor_user_id, supervisor_record_id, assignment_status,
            assigned_by_coordinator_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE', $7)`,
        [
          scope.tenant.institutionId,
          scope.programmeId,
          scope.sessionId,
          projectId,
          a.userId,
          a.recordId,
          scope.command.coordinatorId,
        ],
      );
      return { b, projectId };
    }

    const closed = await seedScope("REA9", { sessionStatus: "CLOSED" });
    const closedSeed = await seedDirect(closed);
    await expectAppError(
      reassign(closed, closedSeed.projectId, closedSeed.b.recordId),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );

    const archived = await seedScope("REA10", {
      programmeStatus: "ARCHIVED",
    });
    const archivedSeed = await seedDirect(archived);
    await expectAppError(
      reassign(archived, archivedSeed.projectId, archivedSeed.b.recordId),
      "PROGRAMME_ARCHIVED",
      409,
    );

    const revoked = await seedScope("REA11", {
      appointmentStatus: "ARCHIVED",
    });
    const revokedSeed = await seedDirect(revoked);
    await expectAppError(
      reassign(revoked, revokedSeed.projectId, revokedSeed.b.recordId),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });
});
