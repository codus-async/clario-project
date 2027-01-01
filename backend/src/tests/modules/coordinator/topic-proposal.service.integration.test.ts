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
import { TopicProposalService } from "../../../modules/coordinator/topic-proposal.service.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");
const FEEDBACK =
  "The scope is too broad for one session; narrow the research questions.";

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: TopicProposalService;
let allocationService: AllocationGroupService;

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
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
  options: { institutionalId?: string; fullName?: string } = {},
): Promise<string> {
  const tag = uniq(code);
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, 'ACTIVE', FALSE, FALSE) RETURNING id`,
    [
      institutionId,
      options.institutionalId ?? `${tag}/001`,
      options.fullName ?? `User ${tag}`,
      `${tag.toLowerCase()}@example.edu`,
    ],
  );
  return firstRow(user.rows).id;
}

async function seedTenant(code: string): Promise<Tenant> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Topic Contact', $3, 'ACTIVE') RETURNING id`,
    [
      `Topic University ${code}`,
      code.slice(0, 20).toLowerCase(),
      `topic-${code.toLowerCase()}@example.edu`,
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
): Promise<void> {
  await sql.query(
    `INSERT INTO user_role_assignments
       (institution_id, user_id, role_code, assigned_by_user_id)
     VALUES ($1, $2, $3, $4)`,
    [tenant.institutionId, userId, role, tenant.adminId],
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
  const sessionTag = uniq("S");
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [
      tenant.institutionId,
      `2026/2027-${sessionTag}`,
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

/** Per-project command for a student/supervisor/coordinator actor. */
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
    keywords: ["milestones", "tracking"],
  };
}

/** Seeds an ACTIVE supervision history row (Step 5 output, seeded here). */
async function seedSupervisor(
  scope: Scope,
  projectId: string,
): Promise<string> {
  const supervisorId = await seedUser(scope.tenant.institutionId, "SUPER", {
    fullName: "Dr Supervisor",
  });
  await seedRole(scope.tenant, supervisorId, "PROJECT_SUPERVISOR");
  const record = await sql.query<{ id: string }>(
    `INSERT INTO supervisor_records
       (institution_id, user_id, primary_department_id, academic_title)
     VALUES ($1, $2, $3, 'Dr.') RETURNING id`,
    [scope.tenant.institutionId, supervisorId, scope.departmentId],
  );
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
      supervisorId,
      firstRow(record.rows).id,
      scope.command.coordinatorId,
    ],
  );
  return supervisorId;
}

async function auditRowsFor(targetEntityId: string) {
  const rows = await sql.query<{
    action_code: string;
    project_id: string | null;
    resulting_state_jsonb: Record<string, unknown> | null;
  }>(
    `SELECT action_code, project_id, resulting_state_jsonb FROM audit_logs
      WHERE target_entity_id = $1 ORDER BY sequence_num ASC`,
    [targetEntityId],
  );
  return rows.rows;
}

async function outboxEventsFor(aggregateId: string) {
  const rows = await sql.query<{
    event_type: string;
    payload_jsonb: Record<string, unknown>;
  }>(
    `SELECT event_type, payload_jsonb
       FROM transactional_outbox_events
      WHERE aggregate_id = $1 ORDER BY created_at ASC, id ASC`,
    [aggregateId],
  );
  return rows.rows;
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
  service = new TopicProposalService({ dependencies });
  allocationService = new AllocationGroupService({ dependencies });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("topic submission (FR-063/FR-064, AC-F20-01, BR-08)", () => {
  it("owner submits awaiting supervisor; coordinator notified; one active enforced; duplicate title warns", async () => {
    const scope = await seedScope("TOP1");
    const a = await seedRegistration(scope, "CSC/001");
    const b = await seedRegistration(scope, "CSC/002");
    const allocA = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    const allocB = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: b.registrationId },
    });

    const proposal = await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, allocA.project_id),
      body: proposalBody("Smart Milestone Tracking for Final-Year Projects"),
    });
    expect(proposal).toMatchObject({
      project_id: allocA.project_id,
      iteration_number: 1,
      parent_proposal_id: null,
      status: "SUBMITTED_AWAITING_SUPERVISOR",
      duplicate_title_warning: false,
      submitted_by_user_id: a.userId,
    });
    const audits = await auditRowsFor(proposal.id);
    expect(audits.map((row) => row.action_code)).toEqual([
      "TOPIC_PROPOSAL_SUBMITTED",
    ]);
    expect(JSON.stringify(audits)).not.toContain("Smart Milestone");
    const events = await outboxEventsFor(proposal.id);
    expect(events.map((row) => row.event_type)).toEqual([
      "TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION",
    ]);
    expect(JSON.stringify(events)).not.toContain("Smart Milestone");

    // One active proposal at a time (decision 9).
    await expectAppError(
      service.submitProposal({
        ...projectCommand(scope, a.userId, RoleCode.STUDENT, allocA.project_id),
        body: proposalBody("Another Entirely Different Topic Title"),
      }),
      "VALIDATION_ERROR",
      400,
      "proposed_title",
    );

    // Exact normalized-title duplicate on another project warns, not blocks.
    const duplicate = await service.submitProposal({
      ...projectCommand(scope, b.userId, RoleCode.STUDENT, allocB.project_id),
      body: proposalBody(
        "  smart   milestone tracking for final-year projects ",
      ),
    });
    expect(duplicate.duplicate_title_warning).toBe(true);
    expect(duplicate.status).toBe("SUBMITTED_AWAITING_SUPERVISOR");

    // History visible to owner and coordinator; unrelated student denied.
    const history = await service.listProposals({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, allocA.project_id),
      query: { limit: 10 },
    });
    expect(history.items.map((item) => item.id)).toEqual([proposal.id]);
    const coordinatorHistory = await service.listProposals({
      ...projectCommand(
        scope,
        scope.command.coordinatorId,
        RoleCode.PROJECT_COORDINATOR,
        allocA.project_id,
      ),
      query: { limit: 10 },
    });
    expect(coordinatorHistory.items).toHaveLength(1);
    await expectAppError(
      service.listProposals({
        ...projectCommand(scope, b.userId, RoleCode.STUDENT, allocA.project_id),
        query: { limit: 10 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    // IA context has no relationship (PEP denies earlier in HTTP).
    await expectAppError(
      service.listProposals({
        ...projectCommand(
          scope,
          scope.tenant.adminId,
          RoleCode.INSTITUTIONAL_ADMIN,
          allocA.project_id,
        ),
        query: { limit: 10 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
  });

  it("group: non-designated member denied BR-08, submitter submits, members read", async () => {
    const scope = await seedScope("TOP2");
    const a = await seedRegistration(scope, "CSC/101");
    const b = await seedRegistration(scope, "CSC/102");
    const group = await allocationService.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-TOP",
        member_student_registration_ids: [a.registrationId, b.registrationId],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });

    await expectAppError(
      service.submitProposal({
        ...projectCommand(scope, b.userId, RoleCode.STUDENT, group.project_id),
        body: proposalBody("Group Topic Submitted By Wrong Member"),
      }),
      "BR_08_DESIGNATED_SUBMITTER_ONLY",
      409,
    );
    const proposal = await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, group.project_id),
      body: proposalBody("Group Topic Submitted By Designated Submitter"),
    });
    expect(proposal.status).toBe("SUBMITTED_AWAITING_SUPERVISOR");
    const memberHistory = await service.listProposals({
      ...projectCommand(scope, b.userId, RoleCode.STUDENT, group.project_id),
      query: { limit: 10 },
    });
    expect(memberHistory.items).toHaveLength(1);
  });

  it("concurrent submissions yield exactly one active proposal", async () => {
    const scope = await seedScope("TOP3");
    const a = await seedRegistration(scope, "CSC/201");
    const alloc = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    const command = projectCommand(
      scope,
      a.userId,
      RoleCode.STUDENT,
      alloc.project_id,
    );
    const results = await Promise.allSettled([
      service.submitProposal({
        ...command,
        body: proposalBody("Concurrent Topic Proposal Number One"),
      }),
      service.submitProposal({
        ...command,
        body: proposalBody("Concurrent Topic Proposal Number Two"),
      }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
    const count = await sql.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM topic_proposals WHERE project_id = $1`,
      [alloc.project_id],
    );
    expect(count.rows[0]?.count).toBe("1");
  });
});

describe("supervisor decision and revision (FR-066/FR-067, AC-F20-02…04)", () => {
  it("reject with feedback, revision linked under review, approve locks title and blocks membership change", async () => {
    const scope = await seedScope("DEC1");
    const a = await seedRegistration(scope, "CSC/301");
    const b = await seedRegistration(scope, "CSC/302");
    const c = await seedRegistration(scope, "CSC/303");
    const group = await allocationService.createGroup({
      ...scope.command,
      body: {
        group_code: "CSC-GRP-DEC",
        member_student_registration_ids: [a.registrationId, b.registrationId],
        designated_submitter_registration_ids: [a.registrationId],
      },
    });
    const proposal = await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, group.project_id),
      body: proposalBody("A Very Broad Artificial Intelligence Platform"),
    });
    const supervisorId = await seedSupervisor(scope, group.project_id);
    const supervisorCommand = projectCommand(
      scope,
      supervisorId,
      RoleCode.PROJECT_SUPERVISOR,
      group.project_id,
    );

    // BR-26: coordinator cannot decide; unassigned supervisor cannot either.
    await expectAppError(
      service.decideProposal({
        ...projectCommand(
          scope,
          scope.command.coordinatorId,
          RoleCode.PROJECT_COORDINATOR,
          group.project_id,
        ),
        proposalId: proposal.id,
        body: { decision: "APPROVE" },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );
    const strangerId = await seedUser(scope.tenant.institutionId, "SUPER2");
    await expectAppError(
      service.decideProposal({
        ...projectCommand(
          scope,
          strangerId,
          RoleCode.PROJECT_SUPERVISOR,
          group.project_id,
        ),
        proposalId: proposal.id,
        body: { decision: "APPROVE" },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    const rejected = await service.decideProposal({
      ...supervisorCommand,
      proposalId: proposal.id,
      body: { decision: "REJECT", supervisor_feedback: FEEDBACK },
    });
    expect(rejected).toMatchObject({
      status: "REJECTED",
      supervisor_feedback: FEEDBACK,
      reviewed_by_supervisor_id: supervisorId,
    });
    // Deciding a decided proposal is rejected.
    await expectAppError(
      service.decideProposal({
        ...supervisorCommand,
        proposalId: proposal.id,
        body: { decision: "APPROVE" },
      }),
      "VALIDATION_ERROR",
      400,
      "decision",
    );

    // AC-F20-04: revision auto-links to the rejected proposal, under review.
    const revision = await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, group.project_id),
      body: proposalBody("Narrowed Milestone Tracking For One Department"),
    });
    expect(revision).toMatchObject({
      iteration_number: 2,
      parent_proposal_id: proposal.id,
      status: "UNDER_SUPERVISOR_REVIEW",
    });
    const revisionEvents = await outboxEventsFor(revision.id);
    expect(revisionEvents.map((row) => row.event_type)).toEqual([
      "TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION",
    ]);

    const approved = await service.decideProposal({
      ...supervisorCommand,
      proposalId: revision.id,
      body: { decision: "APPROVE" },
    });
    expect(approved.status).toBe("APPROVED");
    const project = await sql.query<{
      approved_topic_title: string | null;
      lifecycle_status: string;
    }>(
      `SELECT approved_topic_title, lifecycle_status FROM projects WHERE id = $1`,
      [group.project_id],
    );
    expect(project.rows[0]).toEqual({
      approved_topic_title: "Narrowed Milestone Tracking For One Department",
      lifecycle_status: "ACTIVE_SUPERVISION",
    });
    const decisionEvents = await outboxEventsFor(revision.id);
    expect(
      decisionEvents.filter(
        (row) => row.event_type === "TOPIC_PROPOSAL_DECISION_NOTIFICATION",
      ),
    ).toHaveLength(2);
    expect(JSON.stringify(decisionEvents)).not.toContain("Narrowed");

    // OD-01 integration: membership adjustment blocked after real approval.
    await expectAppError(
      allocationService.addGroupMember({
        ...scope.command,
        groupId: group.id,
        body: {
          student_registration_id: c.registrationId,
          justification: "Coordinator adjustment after topic approval.",
        },
      }),
      "VALIDATION_ERROR",
      400,
      "group_id",
    );
    // No further proposals after approval.
    await expectAppError(
      service.submitProposal({
        ...projectCommand(scope, a.userId, RoleCode.STUDENT, group.project_id),
        body: proposalBody("Yet Another Topic After Approval Here"),
      }),
      "VALIDATION_ERROR",
      400,
      "project_id",
    );
  });
});

describe("alternative topic response (FR-068, OD-02)", () => {
  async function alternativeSetup(code: string) {
    const scope = await seedScope(code);
    const a = await seedRegistration(scope, `CSC/${code}`);
    const alloc = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    const proposal = await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, alloc.project_id),
      body: proposalBody("Original Topic The Supervisor Redirects"),
    });
    const supervisorId = await seedSupervisor(scope, alloc.project_id);
    const suggested = await service.decideProposal({
      ...projectCommand(
        scope,
        supervisorId,
        RoleCode.PROJECT_SUPERVISOR,
        alloc.project_id,
      ),
      proposalId: proposal.id,
      body: {
        decision: "SUGGEST_ALTERNATIVE",
        supervisor_feedback: FEEDBACK,
        alternative_topic_title: "Alternative Topic With A Clearer Scope",
        alternative_topic_description:
          "Focus on one department's milestone workflow end to end.",
        alternative_topic_rationale:
          "A narrower scope is achievable within the session.",
      },
    });
    expect(suggested.status).toBe("ALTERNATIVE_SUGGESTED");
    return { scope, a, alloc, proposal, supervisorId };
  }

  it("accept creates revised iteration for sign-off, never auto-approval", async () => {
    const { scope, a, alloc, proposal, supervisorId } =
      await alternativeSetup("ALT1");
    const revised = await service.respondToAlternative({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, alloc.project_id),
      proposalId: proposal.id,
      body: {
        response: "ACCEPT",
        problem_statement: proposalBody("x").problem_statement,
        objectives: proposalBody("x").objectives,
        methodology: proposalBody("x").methodology,
      },
    });
    expect(revised).toMatchObject({
      iteration_number: 2,
      parent_proposal_id: proposal.id,
      proposed_title: "Alternative Topic With A Clearer Scope",
      status: "UNDER_SUPERVISOR_REVIEW",
    });
    const project = await sql.query<{
      approved_topic_title: string | null;
      lifecycle_status: string;
    }>(
      `SELECT approved_topic_title, lifecycle_status FROM projects WHERE id = $1`,
      [alloc.project_id],
    );
    expect(project.rows[0]).toEqual({
      approved_topic_title: null,
      lifecycle_status: "TOPIC_PROPOSAL",
    });
    const history = await service.listProposals({
      ...projectCommand(
        scope,
        supervisorId,
        RoleCode.PROJECT_SUPERVISOR,
        alloc.project_id,
      ),
      query: { limit: 10 },
    });
    expect(history.items.map((item) => item.status)).toEqual([
      "UNDER_SUPERVISOR_REVIEW",
      "SUPERSEDED",
    ]);
    const events = await outboxEventsFor(revised.id);
    expect(events.map((row) => row.event_type)).toEqual([
      "TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION",
    ]);
    expect(
      (await auditRowsFor(proposal.id)).map((row) => row.action_code),
    ).toContain("TOPIC_ALTERNATIVE_RESPONDED");
  });

  it("decline rejects awaiting revision; revision then links to it", async () => {
    const { scope, a, alloc, proposal } = await alternativeSetup("ALT2");
    const declined = await service.respondToAlternative({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, alloc.project_id),
      proposalId: proposal.id,
      body: { response: "DECLINE" },
    });
    expect(declined).toMatchObject({
      status: "REJECTED",
      supervisor_feedback: FEEDBACK,
    });
    const revision = await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, alloc.project_id),
      body: {
        ...proposalBody("Revised Topic After Declining Alternative"),
        parent_proposal_id: proposal.id,
      },
    });
    expect(revision).toMatchObject({
      iteration_number: 2,
      parent_proposal_id: proposal.id,
      status: "UNDER_SUPERVISOR_REVIEW",
    });
  });
});

describe("coordinator monitoring and scope guards (FR-069, AC-F12-03)", () => {
  it("monitoring filters by FR-069 vocabulary incl. NO_TOPIC_PROPOSED, search and pagination", async () => {
    const scope = await seedScope("MON1");
    const a = await seedRegistration(scope, "CSC/401");
    const b = await seedRegistration(scope, "CSC/402");
    const c = await seedRegistration(scope, "CSC/403");
    const allocA = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: b.registrationId },
    });
    await service.submitProposal({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, allocA.project_id),
      body: proposalBody("Monitoring Visible Topic Proposal Title"),
    });
    void c;

    const all = await service.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 10 },
    });
    expect(all.items).toHaveLength(2);
    expect(
      all.items.find((item) => item.project_id === allocA.project_id),
    ).toMatchObject({
      topic_status: "SUBMITTED_AWAITING_SUPERVISOR",
      latest_iteration_number: 1,
      student_count: 1,
      designated_submitter_matriculation_number: "CSC/401",
    });
    expect(JSON.stringify(all)).not.toContain("Monitoring Visible");

    const noTopic = await service.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 10, topic_status: "NO_TOPIC_PROPOSED" },
    });
    expect(noTopic.items).toHaveLength(1);
    expect(noTopic.items[0]?.topic_status).toBeNull();

    const searched = await service.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 10, search: "csc/401" },
    });
    expect(searched.items.map((item) => item.project_id)).toEqual([
      allocA.project_id,
    ]);

    const page1 = await service.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 1 },
    });
    expect(page1.has_more).toBe(true);
    const page2 = await service.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 1, cursor: page1.next_cursor ?? undefined },
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]?.project_id).not.toBe(page1.items[0]?.project_id);
  });

  it("closed session and archived programme deny writes, reads stay open; revoked appointment fails closed", async () => {
    // Closed: allocate in ACTIVE scope, then close the session directly.
    const scope = await seedScope("GRD1");
    const a = await seedRegistration(scope, "CSC/501");
    const alloc = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: a.registrationId },
    });
    await sql.query(
      `UPDATE academic_sessions SET status = 'CLOSED' WHERE id = $1`,
      [scope.sessionId],
    );
    await expectAppError(
      service.submitProposal({
        ...projectCommand(scope, a.userId, RoleCode.STUDENT, alloc.project_id),
        body: proposalBody("Topic In A Closed Academic Session"),
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
    const history = await service.listProposals({
      ...projectCommand(scope, a.userId, RoleCode.STUDENT, alloc.project_id),
      query: { limit: 10 },
    });
    expect(history.items).toEqual([]);
    const monitoring = await service.listCoordinatorTopicProposals({
      ...scope.command,
      query: { limit: 10 },
    });
    expect(monitoring.items).toHaveLength(1);

    // Archived programme.
    const archived = await seedScope("GRD2");
    const d = await seedRegistration(archived, "CSC/502");
    const allocD = await allocationService.allocateIndividual({
      ...archived.command,
      body: { student_registration_id: d.registrationId },
    });
    await sql.query(`UPDATE programmes SET status = 'ARCHIVED' WHERE id = $1`, [
      archived.programmeId,
    ]);
    await expectAppError(
      service.submitProposal({
        ...projectCommand(
          archived,
          d.userId,
          RoleCode.STUDENT,
          allocD.project_id,
        ),
        body: proposalBody("Topic In An Archived Programme Scope"),
      }),
      "PROGRAMME_ARCHIVED",
      409,
    );

    // Revoked appointment: coordinator monitoring/history fail closed.
    const revoked = await seedScope("GRD3", {
      appointmentStatus: "ARCHIVED",
    });
    await expectAppError(
      service.listCoordinatorTopicProposals({
        ...revoked.command,
        query: { limit: 10 },
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    // Cross-tenant project reads as 404.
    const other = await seedScope("GRD4");
    const e = await seedRegistration(other, "CSC/503");
    await expectAppError(
      service.listProposals({
        ...projectCommand(other, e.userId, RoleCode.STUDENT, alloc.project_id),
        query: { limit: 10 },
      }),
      "RESOURCE_NOT_FOUND",
      404,
    );
  });
});
