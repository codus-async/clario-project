import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { MilestoneType, RoleCode } from "@clario/shared-contracts";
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
  service = new MilestoneService({ dependencies });
  allocationService = new AllocationGroupService({ dependencies });
  topicService = new TopicProposalService({ dependencies });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("milestone configuration and deadlines (FR-087, FR-089–FR-097)", () => {
  it("configures sequence, guidelines, states at allocation, unlock at topic approval (AC-F29-01, AC-F30-01)", async () => {
    const scope = await seedScope("MS1");
    const m1 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 1", "2027-02-01T23:59:00+01:00", {
        permitted_extensions: ["pdf", "docx"],
      }),
    });
    const m2 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 2 & 3", "2027-03-15T23:59:00+01:00"),
    });
    const m3 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Final Consolidated Project", "2027-05-31T23:59:00+01:00", {
        milestone_type: MilestoneType.FINAL_SUBMISSION,
      }),
    });
    expect([m1.sequence_number, m2.sequence_number, m3.sequence_number]).toEqual([1, 2, 3]);
    expect(m1.deadline_utc).toBe("2027-02-01T22:59:00.000Z");
    expect(m1.institution_timezone).toBe("Africa/Lagos");
    expect(m1.deadline_display).toContain("Africa/Lagos");
    expect(m1.permitted_extensions).toEqual(["pdf", "docx"]);
    expect(m2.permitted_extensions).toEqual(["pdf", "doc", "docx", "ppt", "pptx"]);

    await service.updateProgrammeGuidelines({
      ...scope.command,
      body: { project_guidelines_markdown: "# Guidelines\nSubmit PDF." },
    });
    const list = await service.listMilestones({ ...scope.command });
    expect(list.milestones.map((m) => m.title)).toEqual([
      "Chapter 1",
      "Chapter 2 & 3",
      "Final Consolidated Project",
    ]);
    expect(list.project_guidelines_markdown).toContain("Guidelines");

    // Allocation materialises states, all LOCKED before topic approval.
    const student = await seedRegistration(scope, "CSC/MS1");
    const alloc = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: student.registrationId },
    });
    let states = await statesFor(alloc.project_id);
    expect(states.map((s) => s.progress_state)).toEqual([
      "LOCKED",
      "LOCKED",
      "LOCKED",
    ]);

    // Topic approval unlocks Milestone 1 only (FR-090).
    const supervisor = await seedSupervisor(scope);
    const proposal = await topicService.submitProposal({
      ...projectCommand(scope, student.userId, RoleCode.STUDENT, alloc.project_id),
      body: {
        proposed_title: "Milestone Tracking For Final Year Projects",
        problem_statement:
          "Final-year students struggle to track project milestones across fragmented departmental processes and paper records.",
        objectives:
          "Design, implement and evaluate a system that makes milestone tracking transparent for students and supervisors.",
        methodology:
          "Iterative prototyping with structured evaluation by final-year students and supervisors.",
        keywords: ["milestones"],
      },
    });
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
        alloc.project_id,
        supervisor.userId,
        supervisor.recordId,
        scope.command.coordinatorId,
      ],
    );
    await topicService.decideProposal({
      ...projectCommand(scope, supervisor.userId, RoleCode.PROJECT_SUPERVISOR, alloc.project_id),
      proposalId: proposal.id,
      body: { decision: "APPROVE" },
    });
    states = await statesFor(alloc.project_id);
    expect(states.map((s) => s.progress_state)).toEqual([
      "IN_PROGRESS_NOT_SUBMITTED",
      "LOCKED",
      "LOCKED",
    ]);

    // Deadline change notifies the project student (FR-097) and audits.
    const updated = await service.updateMilestone({
      ...scope.command,
      milestoneId: m1.milestone_id,
      body: { deadline_utc: "2027-02-08T23:59:00+01:00" },
    });
    expect(updated.project_states_deadline_updated).toBe(1);
    states = await statesFor(alloc.project_id);
    expect(new Date(states[0]?.effective_deadline_utc as Date).toISOString()).toBe(
      "2027-02-08T22:59:00.000Z",
    );
    const outbox = await sql.query<{ event_type: string; payload_jsonb: { email: string } }>(
      `SELECT event_type, payload_jsonb FROM transactional_outbox_events
        WHERE institution_id = $1 AND event_type = 'MILESTONE_DEADLINE_NOTIFICATION'`,
      [scope.tenant.institutionId],
    );
    expect(outbox.rows.length).toBeGreaterThanOrEqual(1);
    expect(
      outbox.rows.some((r) => r.payload_jsonb.email.endsWith("@example.edu")),
    ).toBe(true);
    const audit = await sql.query<{ action_code: string }>(
      `SELECT action_code FROM audit_logs WHERE institution_id = $1
        AND action_code LIKE 'MILESTONE_%' ORDER BY created_at`,
      [scope.tenant.institutionId],
    );
    expect(audit.rows.map((r) => r.action_code)).toContain("MILESTONE_CONFIGURED");
    expect(audit.rows.map((r) => r.action_code)).toContain("MILESTONE_UPDATED");
  });

  it("rejects out-of-order/out-of-session deadlines, duplicate titles, append-after-final (AC-F30-02)", async () => {
    const scope = await seedScope("MS2");
    await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 1", "2026-12-15T23:59:00+01:00"),
    });
    await expectAppError(
      service.createMilestone({
        ...scope.command,
        body: milestoneBody("Chapter 2", "2026-12-01T23:59:00+01:00"),
      }),
      "VALIDATION_ERROR",
      400,
      "deadline_utc",
    );
    await expectAppError(
      service.createMilestone({
        ...scope.command,
        body: milestoneBody("Chapter 2", "2027-09-01T23:59:00+01:00"),
      }),
      "VALIDATION_ERROR",
      400,
      "deadline_utc",
    );
    await expectAppError(
      service.createMilestone({
        ...scope.command,
        body: milestoneBody("chapter 1", "2027-01-15T23:59:00+01:00"),
      }),
      "VALIDATION_ERROR",
      400,
      "title",
    );
    await expectAppError(
      service.createMilestone({
        ...scope.command,
        body: milestoneBody("Chapter 2", "2027-01-15T23:59:00+01:00", {
          sequence_number: 5,
        }),
      }),
      "VALIDATION_ERROR",
      400,
      "sequence_number",
    );
    const m2 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Final", "2027-05-31T23:59:00+01:00", {
        milestone_type: MilestoneType.FINAL_SUBMISSION,
      }),
    });
    await expectAppError(
      service.createMilestone({
        ...scope.command,
        body: milestoneBody("Extra", "2027-06-15T23:59:00+01:00"),
      }),
      "VALIDATION_ERROR",
      400,
      "milestone_type",
    );
    // Final type on a non-last milestone is rejected.
    const list = await service.listMilestones({ ...scope.command });
    const first = list.milestones[0];
    await expectAppError(
      service.updateMilestone({
        ...scope.command,
        milestoneId: first?.milestone_id as string,
        body: { milestone_type: MilestoneType.FINAL_SUBMISSION },
      }),
      "VALIDATION_ERROR",
      400,
      "milestone_type",
    );
    expect(m2.milestone_type).toBe("FINAL_SUBMISSION");
    // No-op patch: no audit row added.
    const before = await sql.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM audit_logs
        WHERE institution_id = $1 AND action_code = 'MILESTONE_UPDATED'`,
      [scope.tenant.institutionId],
    );
    await service.updateMilestone({
      ...scope.command,
      milestoneId: m2.milestone_id,
      body: { title: "Final" },
    });
    const after = await sql.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM audit_logs
        WHERE institution_id = $1 AND action_code = 'MILESTONE_UPDATED'`,
      [scope.tenant.institutionId],
    );
    expect(after.rows[0]?.n).toBe(before.rows[0]?.n);
  });

  it("deadline propagation skips approved-extension states and re-evaluates overdue (FR-096/FR-097)", async () => {
    const scope = await seedScope("MS3");
    const m1 = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Chapter 1", "2027-03-01T23:59:00+01:00"),
    });
    const mkProject = async (matric: string) => {
      const student = await seedRegistration(scope, matric);
      const alloc = await allocationService.allocateIndividual({
        ...scope.command,
        body: { student_registration_id: student.registrationId },
      });
      await sql.query(
        `UPDATE projects SET approved_topic_title = 'Approved Topic Title Here'
          WHERE id = $1`,
        [alloc.project_id],
      );
      await sql.query(
        `UPDATE project_milestone_states
            SET progress_state = 'IN_PROGRESS_NOT_SUBMITTED'
          WHERE project_id = $1`,
        [alloc.project_id],
      );
      return { student, projectId: alloc.project_id };
    };
    const plain = await mkProject("CSC/MS3A");
    const extended = await mkProject("CSC/MS3B");
    // Approved extension protects the second project's effective deadline.
    await sql.query(
      `UPDATE project_milestone_states
          SET effective_deadline_utc = '2027-04-01T22:59:00Z'
        WHERE project_id = $1`,
      [extended.projectId],
    );
    await sql.query(
      `INSERT INTO deadline_extension_requests
         (institution_id, programme_id, academic_session_id, project_id,
          milestone_id, original_effective_deadline_utc,
          requested_new_deadline_utc, student_reason, requested_by_user_id,
          status, approved_extended_deadline_utc,
          supervisor_user_id, supervisor_decided_at)
       VALUES ($1, $2, $3, $4, $5, '2027-03-01T22:59:00Z',
               '2027-04-01T22:59:00Z', 'Documented medical reasons for delay.',
               $6, 'APPROVED', '2027-04-01T22:59:00Z', $6, now())`,
      [
        scope.tenant.institutionId,
        scope.programmeId,
        scope.sessionId,
        extended.projectId,
        m1.milestone_id,
        extended.student.userId,
      ],
    );

    // Move programme deadline into the past: plain state follows and
    // becomes overdue; extended state is untouched.
    const updated = await service.updateMilestone({
      ...scope.command,
      milestoneId: m1.milestone_id,
      body: { deadline_utc: "2026-12-01T23:59:00+01:00" },
    });
    expect(updated.project_states_deadline_updated).toBe(1);
    const plainStates = await statesFor(plain.projectId);
    expect(
      new Date(plainStates[0]?.effective_deadline_utc as Date).toISOString(),
    ).toBe("2026-12-01T22:59:00.000Z");
    expect(plainStates[0]?.is_overdue).toBe(true);
    const extendedStates = await statesFor(extended.projectId);
    expect(
      new Date(extendedStates[0]?.effective_deadline_utc as Date).toISOString(),
    ).toBe("2027-04-01T22:59:00.000Z");
    expect(extendedStates[0]?.is_overdue).toBe(false);
  });

  it("delete/reorder guards: states and submissions block (AC-F29-03, decision 7)", async () => {
    const scope = await seedScope("MS4");
    const a = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Alpha", "2027-02-01T23:59:00+01:00"),
    });
    const b = await service.createMilestone({
      ...scope.command,
      body: milestoneBody("Beta", "2027-02-01T23:59:00+01:00"),
    });
    // Reorder before any project exists (equal deadlines keep chronology).
    const reordered = await service.reorderMilestones({
      ...scope.command,
      body: { milestone_ids: [b.milestone_id, a.milestone_id] },
    });
    expect(reordered.milestones.map((m) => m.title)).toEqual(["Beta", "Alpha"]);
    // Delete renumbers contiguously.
    await service.deleteMilestone({ ...scope.command, milestoneId: b.milestone_id });
    const list = await service.listMilestones({ ...scope.command });
    expect(list.milestones).toHaveLength(1);
    expect(list.milestones[0]?.sequence_number).toBe(1);

    // Once a project state references it, deletion is blocked.
    const student = await seedRegistration(scope, "CSC/MS4");
    const alloc = await allocationService.allocateIndividual({
      ...scope.command,
      body: { student_registration_id: student.registrationId },
    });
    await expectAppError(
      service.deleteMilestone({ ...scope.command, milestoneId: a.milestone_id }),
      "VALIDATION_ERROR",
      400,
      "milestone_id",
    );

    // With a submission version present, deletion stays blocked (AC-F29-03).
    const state = await sql.query<{ id: string }>(
      `SELECT id FROM project_milestone_states WHERE project_id = $1`,
      [alloc.project_id],
    );
    const object = await sql.query<{ id: string }>(
      `INSERT INTO storage_objects
         (institution_id, project_id, uploaded_by_user_id, document_category,
          storage_bucket, storage_object_key, sanitized_file_name,
          validated_extension, validated_mime_type, file_size_bytes,
          sha256_checksum, malware_scan_status, encryption_key_ref,
          upload_idempotency_token, is_immutable_formal_version)
       VALUES ($1, $2, $3, 'MILESTONE_SUBMISSION', 'bucket', $4, 'chapter1.pdf',
               'pdf', 'application/pdf', 1024, $5, 'CLEAN', 'local',
               $6, TRUE) RETURNING id`,
      [
        scope.tenant.institutionId,
        alloc.project_id,
        student.userId,
        `key-${uniq("K")}`,
        "a".repeat(64),
        `tok-${uniq("T")}`,
      ],
    );
    await sql.query(
      `INSERT INTO submission_versions
         (institution_id, project_id, milestone_id, project_milestone_state_id,
          version_number, storage_object_id, submitted_by_user_id,
          effective_deadline_at_receipt, idempotency_upload_token)
       VALUES ($1, $2, $3, $4, 1, $5, $6, '2027-02-01T22:59:00Z', $7)`,
      [
        scope.tenant.institutionId,
        alloc.project_id,
        a.milestone_id,
        firstRow(state.rows).id,
        firstRow(object.rows).id,
        student.userId,
        `sub-${uniq("S")}`,
      ],
    );
    await expectAppError(
      service.deleteMilestone({ ...scope.command, milestoneId: a.milestone_id }),
      "VALIDATION_ERROR",
      400,
      "milestone_id",
    );
  });

  it("closed/archived/revoked/cross-scope denial; reads stay open (decision 20)", async () => {
    const closed = await seedScope("MS5", { sessionStatus: "CLOSED" });
    await expectAppError(
      service.createMilestone({
        ...closed.command,
        body: milestoneBody("Chapter 1", "2027-02-01T23:59:00+01:00"),
      }),
      "CLOSED_ACADEMIC_SESSION_READ_ONLY",
      409,
    );
    const closedList = await service.listMilestones({ ...closed.command });
    expect(closedList.milestones).toEqual([]);

    const archived = await seedScope("MS6", { programmeStatus: "ARCHIVED" });
    await expectAppError(
      service.createMilestone({
        ...archived.command,
        body: milestoneBody("Chapter 1", "2027-02-01T23:59:00+01:00"),
      }),
      "PROGRAMME_ARCHIVED",
      409,
    );

    const revoked = await seedScope("MS7", { appointmentStatus: "ARCHIVED" });
    await expectAppError(
      service.listMilestones({ ...revoked.command }),
      "OUT_OF_ASSIGNMENT_SCOPE",
      403,
    );

    const scopeA = await seedScope("MS8");
    const scopeB = await seedScope("MS9");
    const created = await service.createMilestone({
      ...scopeA.command,
      body: milestoneBody("Chapter 1", "2027-02-01T23:59:00+01:00"),
    });
    await expectAppError(
      service.updateMilestone({
        ...scopeB.command,
        milestoneId: created.milestone_id,
        body: { title: "Hijacked" },
      }),
      "RESOURCE_NOT_FOUND",
      404,
    );
    // UPCOMING sessions allow configuration (decision 20).
    const upcoming = await seedScope("MSA", { sessionStatus: "UPCOMING" });
    const ok = await service.createMilestone({
      ...upcoming.command,
      body: milestoneBody("Chapter 1", "2027-02-01T23:59:00+01:00"),
    });
    expect(ok.sequence_number).toBe(1);
  });
});
