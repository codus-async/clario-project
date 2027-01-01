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

describe("supervisor assignment (FR-081–FR-083, AC-F24-01/02)", () => {
  it("bulk-assigns individual + group; selector counts, notifications, audit, assign→approve", async () => {
    const scope = await seedScope("ASN1");
    const supervisor = await seedSupervisorRecord(scope);
    const other = await seedSupervisorRecord(scope, {
      fullName: "Prof Bello",
      tags: ["networks"],
    });
    const unavailable = await seedSupervisorRecord(scope, {
      fullName: "Dr Away",
      eligibility: "UNAVAILABLE_ON_LEAVE",
    });

    const individual = await seedReadyIndividual(scope, "CSC/001");
    const g1 = await seedRegistration(scope, "CSC/002");
    const g2 = await seedRegistration(scope, "CSC/003");
    const group = await allocationService.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-ASN",
        member_student_registration_ids: [g1.registrationId, g2.registrationId],
        designated_submitter_registration_ids: [g1.registrationId],
      },
    });
    const groupProposal = await topicService.submitProposal({
      ...projectCommand(scope, g1.userId, RoleCode.STUDENT, group.project_id),
      body: proposalBody("Group Topic For Supervisor Assignment"),
    });

    // Selector: AVAILABLE only (AC-F16-02), workload counts start at 0,
    // search by tag works, no email serialised.
    const selector = await service.listSupervisors({
      ...scope.command,
      query: { limit: 10 },
    });
    expect(selector.items.map((item) => item.supervisor_record_id)).toEqual(
      expect.arrayContaining([supervisor.recordId, other.recordId]),
    );
    expect(
      selector.items.map((item) => item.supervisor_record_id),
    ).not.toContain(unavailable.recordId);
    expect(
      selector.items.every(
        (item) => item.active_assigned_projects_count === 0,
      ),
    ).toBe(true);
    expect(JSON.stringify(selector)).not.toContain("@example.edu");
    const byTag = await service.listSupervisors({
      ...scope.command,
      query: { limit: 10, search: "networks" },
    });
    expect(byTag.items.map((item) => item.supervisor_record_id)).toEqual([
      other.recordId,
    ]);

    const result = await service.assignSupervisor({
      ...scope.command,
      body: {
        project_ids: [individual.projectId, group.project_id],
        supervisor_record_id: supervisor.recordId,
      },
    });
    expect(result.assigned_count).toBe(2);
    expect(result.assignments).toHaveLength(2);
    for (const assignment of result.assignments) {
      expect(assignment).toMatchObject({
        supervisor_record_id: supervisor.recordId,
        supervisor_user_id: supervisor.userId,
        topic_status: "UNDER_SUPERVISOR_REVIEW",
        active_assigned_projects_count: 2,
      });
    }

    const projects = await sql.query<{
      id: string;
      current_supervisor_user_id: string | null;
    }>(
      `SELECT id, current_supervisor_user_id FROM projects WHERE id = ANY($1)`,
      [[individual.projectId, group.project_id]],
    );
    expect(
      projects.rows.every(
        (row) => row.current_supervisor_user_id === supervisor.userId,
      ),
    ).toBe(true);
    const proposals = await sql.query<{ status: string }>(
      `SELECT status FROM topic_proposals WHERE id = ANY($1)`,
      [[individual.proposalId, groupProposal.id]],
    );
    expect(proposals.rows.map((row) => row.status)).toEqual([
      "UNDER_SUPERVISOR_REVIEW",
      "UNDER_SUPERVISOR_REVIEW",
    ]);

    // Notifications: supervisor + students per project, no topic content.
    const events = await sql.query<{
      payload_jsonb: Record<string, unknown>;
    }>(
      `SELECT payload_jsonb FROM transactional_outbox_events
        WHERE event_type = 'SUPERVISOR_ASSIGNMENT_NOTIFICATION'
          AND aggregate_id = ANY($1)`,
      [[individual.projectId, group.project_id]],
    );
    // individual: supervisor+1 student; group: supervisor+2 students.
    expect(events.rows).toHaveLength(5);
    expect(JSON.stringify(events.rows)).not.toContain("Topic For");
    const audits = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs
        WHERE action_code = 'SUPERVISOR_ASSIGNED' AND project_id = ANY($1)`,
      [[individual.projectId, group.project_id]],
    );
    expect(audits.rows).toHaveLength(2);

    // Workload count now reflects both assignments (F-25-lite).
    const after = await service.listSupervisors({
      ...scope.command,
      query: { limit: 10, search: "Okonkwo" },
    });
    expect(after.items[0]?.active_assigned_projects_count).toBe(2);

    // Roster + monitoring + group supervisor fields populate (FR-055 flag).
    const roster = await cohortService.listStudents({
      ...scope.command,
      query: { limit: 10 },
    });
    const rosterRow = roster.items.find(
      (item) => item.matriculation_number === "CSC/001",
    );
    expect(rosterRow?.assigned_supervisor_name).toBe("Dr Okonkwo");
    expect(rosterRow?.assigned_supervisor_eligibility_status).toBe(
      "AVAILABLE",
    );
    const monitoring = await topicService.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 10 },
    });
    expect(
      monitoring.items.every(
        (item) => item.assigned_supervisor_name === "Dr Okonkwo",
      ),
    ).toBe(true);
    const groupWire = await allocationService.getGroup({
      ...scope.command,
      groupId: group.id,
    });
    expect(groupWire.assigned_supervisor_name).toBe("Dr Okonkwo");
    expect(groupWire.assigned_supervisor_eligibility_status).toBe(
      "AVAILABLE",
    );

    // AC-F24-02: unassigned supervisor denied; assigned decides (e2e).
    await expectAppError(
      topicService.decideProposal({
        ...projectCommand(
          scope,
          other.userId,
          RoleCode.PROJECT_SUPERVISOR,
          individual.projectId,
        ),
        proposalId: individual.proposalId,
        body: { decision: "APPROVE" },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    const decided = await topicService.decideProposal({
      ...projectCommand(
        scope,
        supervisor.userId,
        RoleCode.PROJECT_SUPERVISOR,
        individual.projectId,
      ),
      proposalId: individual.proposalId,
      body: { decision: "APPROVE" },
    });
    expect(decided.status).toBe("APPROVED");

    // FR-055: supervisor goes on leave → flagged in coordinator views,
    // excluded from selector, blocked from new assignments.
    await sql.query(
      `UPDATE supervisor_records SET eligibility_status = 'UNAVAILABLE_ON_LEAVE' WHERE id = $1`,
      [supervisor.recordId],
    );
    const flagged = await topicService.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 10 },
    });
    expect(
      flagged.items.every(
        (item) =>
          item.assigned_supervisor_eligibility_status ===
          "UNAVAILABLE_ON_LEAVE",
      ),
    ).toBe(true);
    const selectorAfter = await service.listSupervisors({
      ...scope.command,
      query: { limit: 10 },
    });
    expect(
      selectorAfter.items.map((item) => item.supervisor_record_id),
    ).not.toContain(supervisor.recordId);
  });

  it("gates: no/rejected topic BR-05, unavailable/inactive/role-less supervisor, already assigned, cross-scope", async () => {
    const scope = await seedScope("ASN2");
    const supervisor = await seedSupervisorRecord(scope);
    const onLeave = await seedSupervisorRecord(scope, {
      eligibility: "UNAVAILABLE_ON_LEAVE",
      fullName: "Dr Leave",
    });
    const inactive = await seedSupervisorRecord(scope, {
      eligibility: "INACTIVE",
      fullName: "Dr Inactive",
    });
    const deactivated = await seedSupervisorRecord(scope, {
      accountStatus: "DEACTIVATED",
      fullName: "Dr Gone",
    });
    const roleless = await seedSupervisorRecord(scope, {
      roleStatus: "ARCHIVED",
      fullName: "Dr Roleless",
    });

    // No topic proposal at all.
    const noTopicStudent = await seedRegistration(scope, "CSC/101");
    const noTopic = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: noTopicStudent.registrationId },
    });
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [noTopic.project_id],
          supervisor_record_id: supervisor.recordId,
        },
      }),
      "BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR",
      409,
    );

    // Rejected topic does not satisfy BR-05 (decision 11).
    const rejected = await seedReadyIndividual(scope, "CSC/102");
    await sql.query(
      `UPDATE topic_proposals SET status = 'REJECTED',
         supervisor_feedback = 'Scope too broad; narrow the research questions.'
       WHERE id = $1`,
      [rejected.proposalId],
    );
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [rejected.projectId],
          supervisor_record_id: supervisor.recordId,
        },
      }),
      "BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR",
      409,
    );

    const ready = await seedReadyIndividual(scope, "CSC/103");
    for (const bad of [onLeave, inactive, deactivated, roleless]) {
      await expectAppError(
        service.assignSupervisor({
          ...scope.command,
          body: {
            project_ids: [ready.projectId],
            supervisor_record_id: bad.recordId,
          },
        }),
        "VALIDATION_ERROR",
        400,
        "supervisor_record_id",
      );
    }
    // Selector mirrors the gates: none of the ineligible four appear.
    const selector = await service.listSupervisors({
      ...scope.command,
      query: { limit: 20 },
    });
    expect(selector.items.map((item) => item.supervisor_record_id)).toEqual([
      supervisor.recordId,
    ]);

    // Cross-scope project (other programme/session, same tenant).
    const otherScopeProject = await sql.query<{ id: string }>(
      `INSERT INTO projects
         (institution_id, programme_id, academic_session_id, project_type)
       VALUES ($1, $2, $3, 'INDIVIDUAL') RETURNING id`,
      [scope.tenant.institutionId, scope.programmeId, scope.sessionId],
    );
    // Same scope but no proposal → BR-05; foreign tenant record → 400.
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [firstRow(otherScopeProject.rows).id],
          supervisor_record_id: supervisor.recordId,
        },
      }),
      "BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR",
      409,
    );
    const foreign = await seedScope("ASN2F");
    const foreignSupervisor = await seedSupervisorRecord(foreign);
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [ready.projectId],
          supervisor_record_id: foreignSupervisor.recordId,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "supervisor_record_id",
    );
    const foreignReady = await seedReadyIndividual(foreign, "CSC/104");
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [foreignReady.projectId],
          supervisor_record_id: supervisor.recordId,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "project_ids",
    );

    // Assign, then assigning again (same or different) is F-27 territory.
    await service.assignSupervisor({
      ...scope.command,
      body: {
        project_ids: [ready.projectId],
        supervisor_record_id: supervisor.recordId,
      },
    });
    const second = await seedSupervisorRecord(scope, {
      fullName: "Dr Second",
    });
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [ready.projectId],
          supervisor_record_id: second.recordId,
        },
      }),
      "VALIDATION_ERROR",
      400,
      "project_ids",
    );
  });

  it("bulk is all-or-nothing: one ineligible project rolls back the batch", async () => {
    const scope = await seedScope("ASN3");
    const supervisor = await seedSupervisorRecord(scope);
    const good = await seedReadyIndividual(scope, "CSC/201");
    const badStudent = await seedRegistration(scope, "CSC/202");
    const bad = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: badStudent.registrationId },
    });
    await expectAppError(
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [good.projectId, bad.project_id],
          supervisor_record_id: supervisor.recordId,
        },
      }),
      "BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR",
      409,
    );
    const history = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM project_supervision_history
        WHERE project_id = ANY($1)`,
      [[good.projectId, bad.project_id]],
    );
    expect(history.rows[0]?.count).toBe("0");
    const proposal = await sql.query<{ status: string }>(
      `SELECT status FROM topic_proposals WHERE id = $1`,
      [good.proposalId],
    );
    expect(proposal.rows[0]?.status).toBe("SUBMITTED_AWAITING_SUPERVISOR");
    const events = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM transactional_outbox_events
        WHERE event_type = 'SUPERVISOR_ASSIGNMENT_NOTIFICATION'
          AND aggregate_id = ANY($1)`,
      [[good.projectId, bad.project_id]],
    );
    expect(events.rows[0]?.count).toBe("0");
  });

  it("concurrent assignment of the same project yields exactly one success", async () => {
    const scope = await seedScope("ASN4");
    const a = await seedSupervisorRecord(scope, { fullName: "Dr Alpha" });
    const b = await seedSupervisorRecord(scope, { fullName: "Dr Beta" });
    const ready = await seedReadyIndividual(scope, "CSC/301");
    const results = await Promise.allSettled([
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [ready.projectId],
          supervisor_record_id: a.recordId,
        },
      }),
      service.assignSupervisor({
        ...scope.command,
        body: {
          project_ids: [ready.projectId],
          supervisor_record_id: b.recordId,
        },
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const history = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM project_supervision_history
        WHERE project_id = $1 AND assignment_status = 'ACTIVE'`,
      [ready.projectId],
    );
    expect(history.rows[0]?.count).toBe("1");
  });

  it("closed session / archived programme / revoked appointment deny writes; selector reads stay open", async () => {
    const closed = await seedScope("ASN5", { sessionStatus: "CLOSED" });
    const closedSupervisor = await seedSupervisorRecord(closed);
    const closedStudent = await seedRegistration(closed, "CSC/401");
    // Seed project + proposal directly: allocation/topic writes are
    // themselves closed-session denied.
    const closedProject = await sql.query<{ id: string }>(
      `INSERT INTO projects
         (institution_id, programme_id, academic_session_id, project_type)
       VALUES ($1, $2, $3, 'INDIVIDUAL') RETURNING id`,
      [closed.tenant.institutionId, closed.programmeId, closed.sessionId],
    );
    await sql.query(
      `UPDATE student_project_registrations SET project_id = $1 WHERE id = $2`,
      [firstRow(closedProject.rows).id, closedStudent.registrationId],
    );
    await expectAppError(
      service.assignSupervisor({
        ...closed.command,
        body: {
          project_ids: [firstRow(closedProject.rows).id],
          supervisor_record_id: closedSupervisor.recordId,
        },
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
    const selector = await service.listSupervisors({
      ...closed.command,
      query: { limit: 10 },
    });
    expect(selector.items).toHaveLength(1);

    const archived = await seedScope("ASN6", { programmeStatus: "ARCHIVED" });
    const archivedSupervisor = await seedSupervisorRecord(archived);
    const archivedProject = await sql.query<{ id: string }>(
      `INSERT INTO projects
         (institution_id, programme_id, academic_session_id, project_type)
       VALUES ($1, $2, $3, 'INDIVIDUAL') RETURNING id`,
      [archived.tenant.institutionId, archived.programmeId, archived.sessionId],
    );
    await expectAppError(
      service.assignSupervisor({
        ...archived.command,
        body: {
          project_ids: [firstRow(archivedProject.rows).id],
          supervisor_record_id: archivedSupervisor.recordId,
        },
      }),
      "PROGRAMME_ARCHIVED",
      409,
    );

    const revoked = await seedScope("ASN7", {
      appointmentStatus: "ARCHIVED",
    });
    const revokedSupervisor = await seedSupervisorRecord(revoked);
    await expectAppError(
      service.assignSupervisor({
        ...revoked.command,
        body: {
          project_ids: [firstRow(archivedProject.rows).id],
          supervisor_record_id: revokedSupervisor.recordId,
        },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    await expectAppError(
      service.listSupervisors({ ...revoked.command, query: { limit: 10 } }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });
});
