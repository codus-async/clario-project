import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { RoleCode, SupervisorEligibilityStatus } from "@clario/shared-contracts";
import { Client } from "pg";
import {
  GenericContainer,
  Wait,
  type StartedTestContainer,
} from "testcontainers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PrismaClient } from "../../../generated/prisma/client.js";
import { appendAuditRecord } from "../../../infrastructure/audit/audit-writer.js";
import {
  withTenantTransaction,
  type TenantContext,
} from "../../../infrastructure/database/tenant-transaction.js";
import { COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT } from "../../../infrastructure/outbox/outbox-events.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";
import { InstitutionAssignmentService } from "../../../modules/institution/institution-assignment.service.js";
import { InstitutionUserService } from "../../../modules/institution/institution-user.service.js";
import type { InstitutionActor } from "../../../modules/institution/institution.types.js";
import {
  createCoordinatorAppointmentBodySchema,
  createSupervisorBodySchema,
  listCoordinatorAppointmentsQuerySchema,
  listSupervisorsQuerySchema,
  revokeCoordinatorAppointmentBodySchema,
  updateSupervisorBodySchema,
} from "../../../modules/institution/schemas/institution-assignments.schemas.js";
import { replaceInstitutionUserRolesBodySchema } from "../../../modules/institution/schemas/institution-users.schemas.js";

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");

const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const TEST_CIPHER_KEY = Buffer.alloc(32, 7).toString("base64");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let service: InstitutionAssignmentService;
let userService: InstitutionUserService;
let deletedSessionIds: string[];

function firstRow<T>(rows: readonly T[]): T {
  const row = rows[0];
  if (row === undefined) {
    throw new Error("expected at least one row in the result set");
  }
  return row;
}

interface TenantScope {
  institutionId: string;
  tenantContext: TenantContext;
  actor: InstitutionActor;
}

let counter = 0;
function uniq(prefix: string): string {
  counter += 1;
  return `${prefix}${String(counter)}`;
}

async function seedTenant(code: string): Promise<TenantScope> {
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Assignments Contact', $3, 'ACTIVE') RETURNING id`,
    [
      `Assignments University ${code}`,
      code.slice(0, 20).toLowerCase(),
      `assign-${code.toLowerCase()}@example.edu`,
    ],
  );
  const institutionId = firstRow(institution.rows).id;
  const admin = await seedUserRaw(institutionId, code, "ACTIVE", true);
  await sql.query(
    `INSERT INTO user_role_assignments
       (institution_id, user_id, role_code, assigned_by_user_id)
     VALUES ($1, $2, 'INSTITUTIONAL_ADMIN', $2)`,
    [institutionId, admin],
  );
  return {
    institutionId,
    tenantContext: {
      institutionId,
      isPlatformAdmin: false,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      coordinatorAppointmentId: null,
    },
    actor: {
      userId: admin,
      activeRole: RoleCode.INSTITUTIONAL_ADMIN,
      ip: "203.0.113.9",
    },
  };
}

async function seedUserRaw(
  institutionId: string,
  code: string,
  status: "ACTIVE" | "INVITED" | "DEACTIVATED",
  mfaRequired = false,
): Promise<string> {
  const tag = uniq(code);
  const user = await sql.query<{ id: string }>(
    `INSERT INTO users
       (institution_id, institutional_id_number, full_name, email,
        account_status, mfa_required, mfa_enrolled)
     VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING id`,
    [
      institutionId,
      `${tag}/001`,
      `User ${tag}`,
      `${tag.toLowerCase()}@example.edu`,
      status,
      mfaRequired,
    ],
  );
  return firstRow(user.rows).id;
}

async function seedUser(
  scope: TenantScope,
  roles: RoleCode[],
  status: "ACTIVE" | "INVITED" | "DEACTIVATED" = "ACTIVE",
): Promise<string> {
  const mfa = roles.some(
    (role) =>
      role === RoleCode.INSTITUTIONAL_ADMIN ||
      role === RoleCode.PROJECT_COORDINATOR,
  );
  const userId = await seedUserRaw(scope.institutionId, "U", status, mfa);
  for (const role of roles) {
    await sql.query(
      `INSERT INTO user_role_assignments
         (institution_id, user_id, role_code, assigned_by_user_id)
       VALUES ($1, $2, $3, $4)`,
      [scope.institutionId, userId, role, scope.actor.userId],
    );
  }
  return userId;
}

async function seedHierarchy(
  scope: TenantScope,
  code: string,
  programmeStatus: "ACTIVE" | "ARCHIVED" = "ACTIVE",
): Promise<{ departmentId: string; programmeId: string }> {
  const tag = uniq(code);
  const faculty = await sql.query<{ id: string }>(
    `INSERT INTO faculties (institution_id, name, code, status)
     VALUES ($1, $2, $3, 'ACTIVE') RETURNING id`,
    [scope.institutionId, `Faculty ${tag}`, `F${tag}`.slice(0, 20)],
  );
  const department = await sql.query<{ id: string }>(
    `INSERT INTO departments (institution_id, faculty_id, name, code, status)
     VALUES ($1, $2, $3, $4, 'ACTIVE') RETURNING id`,
    [
      scope.institutionId,
      firstRow(faculty.rows).id,
      `Department ${tag}`,
      tag.slice(0, 20),
    ],
  );
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes
       (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      scope.institutionId,
      firstRow(faculty.rows).id,
      firstRow(department.rows).id,
      `B.Sc. ${tag}`,
      tag.slice(0, 20),
      programmeStatus,
    ],
  );
  return {
    departmentId: firstRow(department.rows).id,
    programmeId: firstRow(programme.rows).id,
  };
}

async function seedAcademicSession(
  scope: TenantScope,
  status: "UPCOMING" | "ACTIVE" | "CLOSED" = "ACTIVE",
): Promise<string> {
  const tag = uniq("S");
  const row = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [scope.institutionId, `2026/2027-${tag}`, status],
  );
  return firstRow(row.rows).id;
}

async function seedLoginSession(
  scope: TenantScope,
  userId: string,
  activeRole: RoleCode,
  appointmentId: string | null = null,
): Promise<string> {
  const row = await sql.query<{ id: string }>(
    `INSERT INTO user_sessions
       (user_id, institution_id, active_role, active_coordinator_appointment_id,
        mfa_verified, expires_at)
     VALUES ($1, $2, $3, $4, TRUE, NOW() + INTERVAL '1 hour') RETURNING id`,
    [userId, scope.institutionId, activeRole, appointmentId],
  );
  return firstRow(row.rows).id;
}

async function sessionState(sessionId: string) {
  const row = await sql.query<{
    is_revoked: boolean;
    revoked_reason: string | null;
  }>(
    `SELECT is_revoked, revoked_reason FROM user_sessions WHERE id = $1`,
    [sessionId],
  );
  return firstRow(row.rows);
}

async function activeRoles(userId: string): Promise<string[]> {
  const rows = await sql.query<{ role_code: string }>(
    `SELECT role_code FROM user_role_assignments
      WHERE user_id = $1 AND status = 'ACTIVE' ORDER BY role_code ASC`,
    [userId],
  );
  return rows.rows.map((row) => row.role_code);
}

async function auditCodesFor(targetEntityId: string): Promise<string[]> {
  const rows = await sql.query<{ action_code: string }>(
    `SELECT action_code FROM audit_logs
      WHERE target_entity_id = $1 ORDER BY sequence_num ASC`,
    [targetEntityId],
  );
  return rows.rows.map((row) => row.action_code);
}

function appointBody(userId: string, programmeId: string, sessionId: string) {
  return createCoordinatorAppointmentBodySchema.parse({
    user_id: userId,
    programme_id: programmeId,
    academic_session_id: sessionId,
  });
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
  deletedSessionIds = [];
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
    sessionStore: {
      delete: async (sessionId: string) => {
        deletedSessionIds.push(sessionId);
      },
    },
    loginProtection: { recordSuccess: async () => undefined },
    passwordResetTokenTtlMinutes: 60,
  };
  service = new InstitutionAssignmentService({ dependencies });
  userService = new InstitutionUserService({ dependencies });
}, 300_000);

afterAll(async () => {
  await db?.$disconnect();
  await sql?.end();
  await container?.stop();
}, 60_000);

describe("F-15 coordinator appointments (FR-049–FR-052, AC-F15-01/02)", () => {
  it("appoints ACTIVE staff: auto-grants Coordinator + MFA, audit + notification, revokes stale sessions (AC-F15-01, FR-051)", async () => {
    const scope = await seedTenant("APPT1");
    const { programmeId } = await seedHierarchy(scope, "CSC");
    const sessionId = await seedAcademicSession(scope);
    const staffId = await seedUser(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const loginId = await seedLoginSession(
      scope,
      staffId,
      RoleCode.PROJECT_SUPERVISOR,
    );

    const created = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffId, programmeId, sessionId),
    });

    expect(created).toMatchObject({
      institution_id: scope.institutionId,
      user_id: staffId,
      programme_id: programmeId,
      academic_session_id: sessionId,
      status: "ACTIVE",
      coordinator_role_granted: true,
      mfa_required: true,
      revoked_at_utc: null,
    });
    expect(await activeRoles(staffId)).toEqual([
      RoleCode.PROJECT_COORDINATOR,
      RoleCode.PROJECT_SUPERVISOR,
    ]);
    const user = firstRow(
      (
        await sql.query<{ mfa_required: boolean }>(
          `SELECT mfa_required FROM users WHERE id = $1`,
          [staffId],
        )
      ).rows,
    );
    expect(user.mfa_required).toBe(true);
    // MFA-mandatory grant: pre-grant session revoked (Step 4 rule).
    expect(await sessionState(loginId)).toEqual({
      is_revoked: true,
      revoked_reason: "ROLE_REVOKED",
    });
    expect(deletedSessionIds).toContain(loginId);

    expect(await auditCodesFor(created.id)).toEqual(["COORDINATOR_APPOINTED"]);
    const events = await sql.query<{
      event_type: string;
      payload_jsonb: Record<string, unknown>;
    }>(
      `SELECT event_type, payload_jsonb FROM transactional_outbox_events
        WHERE aggregate_id = $1`,
      [created.id],
    );
    expect(events.rows).toHaveLength(1);
    expect(firstRow(events.rows).event_type).toBe(
      COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
    );
    expect(firstRow(events.rows).payload_jsonb).toMatchObject({
      programme_code: created.programme_code,
      academic_session_label: created.academic_session_label,
    });
  });

  it("rejects duplicate ACTIVE appointment but allows multiple coordinators per pair and one user across pairs", async () => {
    const scope = await seedTenant("APPT2");
    const first = await seedHierarchy(scope, "CSC");
    const second = await seedHierarchy(scope, "MTH");
    const sessionId = await seedAcademicSession(scope);
    const staffA = await seedUser(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const staffB = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);

    await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffA, first.programmeId, sessionId),
    });
    await expect(
      service.createCoordinatorAppointment({
        ...scope,
        body: appointBody(staffA, first.programmeId, sessionId),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    // Second coordinator for the same pair (approved default).
    const other = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffB, first.programmeId, sessionId),
    });
    expect(other.status).toBe("ACTIVE");
    // Same user, different programme: separate record; role already held and
    // MFA already set, so no session churn.
    const loginId = await seedLoginSession(
      scope,
      staffA,
      RoleCode.PROJECT_COORDINATOR,
    );
    const secondPair = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffA, second.programmeId, sessionId),
    });
    expect(secondPair.coordinator_role_granted).toBe(false);
    expect((await sessionState(loginId)).is_revoked).toBe(false);
  });

  it("rejects student/invited/deactivated targets, archived programme, CLOSED session, cross-tenant refs", async () => {
    const scope = await seedTenant("APPT3");
    const other = await seedTenant("APPT3B");
    const { programmeId } = await seedHierarchy(scope, "CSC");
    const archived = await seedHierarchy(scope, "OLD", "ARCHIVED");
    const sessionId = await seedAcademicSession(scope);
    const closedId = await seedAcademicSession(scope, "CLOSED");
    const staffId = await seedUser(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const studentId = await seedUser(scope, [RoleCode.STUDENT]);
    const invitedId = await seedUser(
      scope,
      [RoleCode.PROJECT_SUPERVISOR],
      "INVITED",
    );
    const deactivatedId = await seedUser(
      scope,
      [RoleCode.PROJECT_SUPERVISOR],
      "DEACTIVATED",
    );
    const foreign = await seedHierarchy(other, "CSC");
    const foreignSession = await seedAcademicSession(other);
    const foreignUser = await seedUser(other, [RoleCode.PROJECT_SUPERVISOR]);

    for (const body of [
      appointBody(studentId, programmeId, sessionId),
      appointBody(invitedId, programmeId, sessionId),
      appointBody(deactivatedId, programmeId, sessionId),
      appointBody(staffId, archived.programmeId, sessionId),
      appointBody(staffId, programmeId, closedId),
      appointBody(foreignUser, programmeId, sessionId),
      appointBody(staffId, foreign.programmeId, sessionId),
      appointBody(staffId, programmeId, foreignSession),
    ]) {
      await expect(
        service.createCoordinatorAppointment({ ...scope, body }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    const count = firstRow(
      (
        await sql.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM coordinator_appointments
            WHERE institution_id = $1`,
          [scope.institutionId],
        )
      ).rows,
    );
    expect(count.count).toBe("0");
  });

  it("self-appointment revokes the actor's own sessions when the role is newly granted", async () => {
    const scope = await seedTenant("APPT4");
    const { programmeId } = await seedHierarchy(scope, "CSC");
    const sessionId = await seedAcademicSession(scope);
    const actorLogin = await seedLoginSession(
      scope,
      scope.actor.userId,
      RoleCode.INSTITUTIONAL_ADMIN,
    );

    const created = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(scope.actor.userId, programmeId, sessionId),
    });
    expect(created.coordinator_role_granted).toBe(true);
    expect((await sessionState(actorLogin)).is_revoked).toBe(true);
    expect(await activeRoles(scope.actor.userId)).toContain(
      RoleCode.PROJECT_COORDINATOR,
    );
  });

  it("revoke: immediate scope loss for bound session only, role retained, idempotent, audited once (FR-052)", async () => {
    const scope = await seedTenant("APPT5");
    const first = await seedHierarchy(scope, "CSC");
    const second = await seedHierarchy(scope, "MTH");
    const sessionId = await seedAcademicSession(scope);
    const staffId = await seedUser(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const apptA = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffId, first.programmeId, sessionId),
    });
    const apptB = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffId, second.programmeId, sessionId),
    });
    const boundLogin = await seedLoginSession(
      scope,
      staffId,
      RoleCode.PROJECT_COORDINATOR,
      apptA.id,
    );
    const otherLogin = await seedLoginSession(
      scope,
      staffId,
      RoleCode.PROJECT_COORDINATOR,
      apptB.id,
    );

    const revoked = await service.revokeCoordinatorAppointment({
      ...scope,
      appointmentId: apptA.id,
      body: revokeCoordinatorAppointmentBodySchema.parse({
        revocation_reason: "Replaced for 2026/2027",
      }),
    });
    expect(revoked).toMatchObject({
      status: "ARCHIVED",
      revocation_reason: "Replaced for 2026/2027",
    });
    expect(revoked.revoked_at_utc).not.toBeNull();
    // Bound session dead immediately; the other appointment's session lives.
    expect(await sessionState(boundLogin)).toEqual({
      is_revoked: true,
      revoked_reason: "SCOPE_REVOKED",
    });
    expect(deletedSessionIds).toContain(boundLogin);
    expect((await sessionState(otherLogin)).is_revoked).toBe(false);
    // Role retained until F-14 removal; MFA sticky.
    expect(await activeRoles(staffId)).toContain(RoleCode.PROJECT_COORDINATOR);

    // Idempotent second revoke: same record, no second audit row.
    const again = await service.revokeCoordinatorAppointment({
      ...scope,
      appointmentId: apptA.id,
      body: revokeCoordinatorAppointmentBodySchema.parse({}),
    });
    expect(again.revoked_at_utc).toBe(revoked.revoked_at_utc);
    expect(await auditCodesFor(apptA.id)).toEqual([
      "COORDINATOR_APPOINTED",
      "COORDINATOR_APPOINTMENT_REVOKED",
    ]);

    // Re-appointment after revoke creates a fresh ACTIVE record.
    const reappointed = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffId, first.programmeId, sessionId),
    });
    expect(reappointed.id).not.toBe(apptA.id);
    expect(reappointed.status).toBe("ACTIVE");
  });

  it("cross-tenant appointment id is 404; list filters + cursor pagination", async () => {
    const scope = await seedTenant("APPT6");
    const other = await seedTenant("APPT6B");
    const { programmeId } = await seedHierarchy(scope, "CSC");
    const sessionId = await seedAcademicSession(scope);
    const staffA = await seedUser(scope, [RoleCode.PROJECT_SUPERVISOR]);
    const staffB = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);
    const a = await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffA, programmeId, sessionId),
    });
    await service.createCoordinatorAppointment({
      ...scope,
      body: appointBody(staffB, programmeId, sessionId),
    });

    await expect(
      service.revokeCoordinatorAppointment({
        ...other,
        appointmentId: a.id,
        body: revokeCoordinatorAppointmentBodySchema.parse({}),
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    const page1 = await service.listCoordinatorAppointments({
      ...scope,
      query: listCoordinatorAppointmentsQuerySchema.parse({ limit: 1 }),
    });
    expect(page1.items).toHaveLength(1);
    expect(page1.has_more).toBe(true);
    const page2 = await service.listCoordinatorAppointments({
      ...scope,
      query: listCoordinatorAppointmentsQuerySchema.parse({
        limit: 1,
        cursor: page1.next_cursor ?? undefined,
      }),
    });
    expect(page2.items).toHaveLength(1);
    expect(firstRow(page2.items).id).not.toBe(firstRow(page1.items).id);

    const byUser = await service.listCoordinatorAppointments({
      ...scope,
      query: listCoordinatorAppointmentsQuerySchema.parse({
        user_id: staffA,
        programme_id: programmeId,
        academic_session_id: sessionId,
        status: "ACTIVE",
      }),
    });
    expect(byUser.items.map((item) => item.id)).toEqual([a.id]);
    const archived = await service.listCoordinatorAppointments({
      ...scope,
      query: listCoordinatorAppointmentsQuerySchema.parse({
        status: "ARCHIVED",
      }),
    });
    expect(archived.items).toHaveLength(0);
  });
});

describe("F-16 supervisor records (FR-053–FR-055, AC-F16-01)", () => {
  function supervisorBody(
    userId: string,
    departmentId: string,
    overrides: Record<string, unknown> = {},
  ) {
    return createSupervisorBodySchema.parse({
      user_id: userId,
      academic_title: "Dr.",
      primary_department_id: departmentId,
      specialization_tags: ["Machine Learning"],
      ...overrides,
    });
  }

  it("creates record for ACTIVE staff and auto-grants Supervisor role (AC-F16-01, FR-054)", async () => {
    const scope = await seedTenant("SUP1");
    const { departmentId } = await seedHierarchy(scope, "CSC");
    const staffId = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);
    const loginId = await seedLoginSession(
      scope,
      staffId,
      RoleCode.PROJECT_EXAMINER,
    );

    const created = await service.createSupervisor({
      ...scope,
      body: supervisorBody(staffId, departmentId),
    });
    expect(created).toMatchObject({
      user_id: staffId,
      academic_title: "Dr.",
      primary_department_id: departmentId,
      specialization_tags: ["Machine Learning"],
      eligibility_status: SupervisorEligibilityStatus.AVAILABLE,
      active_assigned_projects_count: 0,
      supervisor_role_granted: true,
    });
    expect(await activeRoles(staffId)).toContain(RoleCode.PROJECT_SUPERVISOR);
    // Pure non-mandatory addition: session untouched (Step 4 rule).
    expect((await sessionState(loginId)).is_revoked).toBe(false);
    expect(await auditCodesFor(created.id)).toEqual([
      "SUPERVISOR_RECORD_CREATED",
    ]);

    await expect(
      service.createSupervisor({
        ...scope,
        body: supervisorBody(staffId, departmentId),
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  it("rejects student/invited/deactivated targets and archived or cross-tenant departments", async () => {
    const scope = await seedTenant("SUP2");
    const other = await seedTenant("SUP2B");
    const { departmentId } = await seedHierarchy(scope, "CSC");
    const foreign = await seedHierarchy(other, "CSC");
    const archivedDept = await sql.query<{ id: string }>(
      `UPDATE departments SET status = 'ARCHIVED'
        WHERE id = $1 RETURNING id`,
      [(await seedHierarchy(scope, "OLD")).departmentId],
    );
    const studentId = await seedUser(scope, [RoleCode.STUDENT]);
    const invitedId = await seedUser(
      scope,
      [RoleCode.PROJECT_EXAMINER],
      "INVITED",
    );
    const deactivatedId = await seedUser(
      scope,
      [RoleCode.PROJECT_EXAMINER],
      "DEACTIVATED",
    );
    const staffId = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);

    for (const body of [
      supervisorBody(studentId, departmentId),
      supervisorBody(invitedId, departmentId),
      supervisorBody(deactivatedId, departmentId),
      supervisorBody(staffId, firstRow(archivedDept.rows).id),
      supervisorBody(staffId, foreign.departmentId),
    ]) {
      await expect(
        service.createSupervisor({ ...scope, body }),
      ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });

  it("PATCH transitions: INACTIVE keeps role, F-14 removal then reactivation re-grants (Step 4 contract)", async () => {
    const scope = await seedTenant("SUP3");
    const { departmentId } = await seedHierarchy(scope, "CSC");
    const staffId = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);
    const created = await service.createSupervisor({
      ...scope,
      body: supervisorBody(staffId, departmentId),
    });

    const inactive = await service.updateSupervisor({
      ...scope,
      supervisorRecordId: created.id,
      body: updateSupervisorBodySchema.parse({
        eligibility_status: "INACTIVE",
        academic_title: "Prof.",
      }),
    });
    expect(inactive.eligibility_status).toBe(
      SupervisorEligibilityStatus.INACTIVE,
    );
    expect(inactive.academic_title).toBe("Prof.");
    expect(inactive.supervisor_role_granted).toBe(false);
    // Setting INACTIVE does not auto-remove the role.
    expect(await activeRoles(staffId)).toContain(RoleCode.PROJECT_SUPERVISOR);

    // IA removes the role via F-14 (unblocked while INACTIVE).
    await userService.updateUserRoles({
      ...scope,
      userId: staffId,
      body: replaceInstitutionUserRolesBodySchema.parse({
        roles: [RoleCode.PROJECT_EXAMINER],
      }),
    });
    expect(await activeRoles(staffId)).not.toContain(
      RoleCode.PROJECT_SUPERVISOR,
    );

    // Reactivation re-grants, reactivating the same assignment row.
    const reactivated = await service.updateSupervisor({
      ...scope,
      supervisorRecordId: created.id,
      body: updateSupervisorBodySchema.parse({
        eligibility_status: "UNAVAILABLE_ON_LEAVE",
      }),
    });
    expect(reactivated.supervisor_role_granted).toBe(true);
    expect(await activeRoles(staffId)).toContain(RoleCode.PROJECT_SUPERVISOR);
    const rows = await sql.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM user_role_assignments
        WHERE user_id = $1 AND role_code = 'PROJECT_SUPERVISOR'`,
      [staffId],
    );
    expect(firstRow(rows.rows).count).toBe("1");
    expect(await auditCodesFor(created.id)).toEqual([
      "SUPERVISOR_RECORD_CREATED",
      "SUPERVISOR_RECORD_UPDATED",
      "SUPERVISOR_RECORD_UPDATED",
    ]);
  });

  it("unchanged PATCH is a no-op (no audit); cross-tenant id 404; list filters", async () => {
    const scope = await seedTenant("SUP4");
    const other = await seedTenant("SUP4B");
    const first = await seedHierarchy(scope, "CSC");
    const second = await seedHierarchy(scope, "MTH");
    const staffA = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);
    const staffB = await seedUser(scope, [RoleCode.PROJECT_EXAMINER]);
    const a = await service.createSupervisor({
      ...scope,
      body: supervisorBody(staffA, first.departmentId),
    });
    await service.createSupervisor({
      ...scope,
      body: supervisorBody(staffB, second.departmentId, {
        eligibility_status: "UNAVAILABLE_ON_LEAVE",
      }),
    });

    const noop = await service.updateSupervisor({
      ...scope,
      supervisorRecordId: a.id,
      body: updateSupervisorBodySchema.parse({ academic_title: "Dr." }),
    });
    expect(noop.supervisor_role_granted).toBe(false);
    expect(await auditCodesFor(a.id)).toEqual(["SUPERVISOR_RECORD_CREATED"]);

    await expect(
      service.updateSupervisor({
        ...other,
        supervisorRecordId: a.id,
        body: updateSupervisorBodySchema.parse({ academic_title: "Prof." }),
      }),
    ).rejects.toMatchObject({ code: "RESOURCE_NOT_FOUND" });

    const available = await service.listSupervisors({
      ...scope,
      query: listSupervisorsQuerySchema.parse({
        eligibility_status: "AVAILABLE",
      }),
    });
    expect(available.items.map((item) => item.id)).toEqual([a.id]);
    const byDept = await service.listSupervisors({
      ...scope,
      query: listSupervisorsQuerySchema.parse({
        department_id: second.departmentId,
      }),
    });
    expect(byDept.items.map((item) => item.user_id)).toEqual([staffB]);
    const byUser = await service.listSupervisors({
      ...scope,
      query: listSupervisorsQuerySchema.parse({ user_id: staffA }),
    });
    expect(byUser.items.map((item) => item.id)).toEqual([a.id]);
  });
});
