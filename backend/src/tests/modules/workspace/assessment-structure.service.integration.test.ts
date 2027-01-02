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
import { LocalFsStorageAdapter } from "../../../infrastructure/storage/local-fs-storage.js";
import { BypassMalwareScanner } from "../../../infrastructure/storage/malware-scanner.js";
import type { UpdateAssessmentStructureBody } from "../../../modules/workspace/assessment-structure.schemas.js";
import { AssessmentStructureService } from "../../../modules/workspace/assessment-structure.service.js";
import type { WorkspaceDependencies } from "../../../modules/workspace/document.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 6 Step 0 assessment structure (F-51): defaults + full
 * replacement (FR-172, AC-F51-01), audit previous/resulting with no
 * outbox, lock once an assessment is submitted (FR-177, AC-F51-03,
 * decision 3), CLOSED-session carve-out (decision 20), archived
 * programme block, IA/student denial and revoked appointment.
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
  programmeId: string;
  sessionId: string;
  projectId: string;
  registrationId: string;
  studentId: string;
  supervisorId: string;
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

async function seedScope(
  code: string,
  options: { sessionStatus?: string; programmeStatus?: string } = {},
): Promise<Seed> {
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
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      institutionId,
      firstRow(faculty.rows).id,
      firstRow(department.rows).id,
      `Prog ${tag}`,
      tag.slice(0, 20),
      options.programmeStatus ?? "ACTIVE",
    ],
  );
  const programmeId = firstRow(programme.rows).id;
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', $3) RETURNING id`,
    [institutionId, `2026/2027-${tag}`, options.sessionStatus ?? "ACTIVE"],
  );
  const sessionId = firstRow(session.rows).id;
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects
       (institution_id, programme_id, academic_session_id, project_type,
        approved_topic_title, lifecycle_status)
     VALUES ($1, $2, $3, 'INDIVIDUAL', 'Approved topic', 'FINAL_SUBMITTED')
     RETURNING id`,
    [institutionId, programmeId, sessionId],
  );
  const projectId = firstRow(project.rows).id;
  const studentId = await seedUser(institutionId, "STU");
  const registration = await sql.query<{ id: string }>(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, cohort_status, arrangement_type, project_id,
        registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, 'ALLOCATED', 'INDIVIDUAL', $6, $7)
     RETURNING id`,
    [institutionId, programmeId, sessionId, studentId, `${tag}/001`, projectId, adminId],
  );
  const supervisorId = await seedUser(institutionId, "SUPER");
  const coordinatorId = await seedUser(institutionId, "COORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [institutionId, coordinatorId, programmeId, sessionId, adminId],
  );
  return {
    institutionId,
    programmeId,
    sessionId,
    projectId,
    registrationId: firstRow(registration.rows).id,
    studentId,
    supervisorId,
    coordinatorId,
    appointmentId: firstRow(appointment.rows).id,
  };
}

function context(
  seed: Seed,
  activeRole: RoleCode,
  appointmentId: string | null = null,
): TenantContext {
  return {
    institutionId: seed.institutionId,
    isPlatformAdmin: false,
    activeRole,
    coordinatorAppointmentId: appointmentId,
  };
}

function actor(userId: string, activeRole: RoleCode): WorkspaceActor {
  return { userId, activeRole, ip: "127.0.0.1" };
}

function makeService(): AssessmentStructureService {
  const dependencies: WorkspaceDependencies = {
    runInTenantTransaction: (ctx, handler) =>
      withTenantTransaction(ctx, handler, { client: db }),
    auditWriter: { appendAuditRecord },
    storage: new LocalFsStorageAdapter({
      root: "/tmp/clario-assessment-structure-test",
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    }),
    malwareScanner: new BypassMalwareScanner(),
  };
  return new AssessmentStructureService({ dependencies });
}

function criterion(id: string, max: string, sequence = 1) {
  return {
    criterion_id: id,
    title: `Criterion ${id}`,
    description: null,
    max_marks: max,
    sequence_order: sequence,
  };
}

const BODY: UpdateAssessmentStructureBody = {
  total_max_marks: "100.0000",
  supervisor_max_marks: "30.0000",
  examiner_document_max_marks: "40.0000",
  examiner_defence_max_marks: "30.0000",
  pass_mark_threshold: "45.0000",
  examiner_consolidation_method: "ARITHMETIC_MEAN" as UpdateAssessmentStructureBody["examiner_consolidation_method"],
  final_rounding_mode: "ROUND_HALF_UP_2DP" as UpdateAssessmentStructureBody["final_rounding_mode"],
  supervisor_criteria: [criterion("sup-1", "30.0000")],
  examiner_document_criteria: [criterion("doc-1", "40.0000")],
  examiner_defence_criteria: [criterion("def-1", "30.0000")],
  grade_scale_bands: [
    { letter_grade: "F", min_score: "0.0000", max_score: "45.0000", outcome: "FAIL" as UpdateAssessmentStructureBody["grade_scale_bands"][number]["outcome"] },
    { letter_grade: "A", min_score: "45.0000", max_score: "100.0000", outcome: "PASS" as UpdateAssessmentStructureBody["grade_scale_bands"][number]["outcome"] },
  ],
  supervisor_assessment_due_utc: null,
};

function coordinatorCmd(
  seed: Seed,
  overrides: { userId?: string; role?: RoleCode; appointmentId?: string } = {},
) {
  const appointmentId = overrides.appointmentId ?? seed.appointmentId;
  const role = overrides.role ?? RoleCode.PROJECT_COORDINATOR;
  return {
    institutionId: seed.institutionId,
    tenantContext: context(seed, role, appointmentId),
    actor: actor(overrides.userId ?? seed.coordinatorId, role),
    appointmentId,
  };
}

async function getStructure(
  seed: Seed,
  overrides: { userId?: string; role?: RoleCode } = {},
) {
  return makeService().getStructure(coordinatorCmd(seed, overrides));
}

async function putStructure(
  seed: Seed,
  body: typeof BODY = BODY,
  overrides: { userId?: string; role?: RoleCode } = {},
) {
  return makeService().updateStructure({
    ...coordinatorCmd(seed, overrides),
    body,
  });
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

async function audits(seed: Seed) {
  const rows = await sql.query<{
    previous_state_jsonb: Record<string, unknown> | null;
    resulting_state_jsonb: Record<string, unknown> | null;
    actor_user_id: string;
  }>(
    `SELECT previous_state_jsonb, resulting_state_jsonb, actor_user_id
       FROM audit_logs
      WHERE institution_id = $1 AND action_code = 'ASSESSMENT_STRUCTURE_UPDATED'
      ORDER BY sequence_num`,
    [seed.institutionId],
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

describe("assessment structure (F-51)", () => {
  it("defaults 30/40/30 pass 45; PUT/GET round-trip; no-op writes no audit; no outbox", async () => {
    const seed = await seedScope("AS1");
    const initial = await getStructure(seed);
    expect(initial.is_configured).toBe(false);
    expect(initial.is_locked).toBe(false);
    expect(initial.id).toBeNull();
    expect(initial.supervisor_max_marks).toBe("30.0000");
    expect(initial.examiner_document_max_marks).toBe("40.0000");
    expect(initial.examiner_defence_max_marks).toBe("30.0000");
    expect(initial.total_max_marks).toBe("100.0000");
    expect(initial.pass_mark_threshold).toBe("45.0000");
    expect(initial.examiner_consolidation_method).toBe("ARITHMETIC_MEAN");
    expect(initial.grade_scale_bands).toHaveLength(5);
    expect(initial.supervisor_assessment_due_utc).toBeNull();

    const saved = await putStructure(seed, {
      ...BODY,
      supervisor_assessment_due_utc: "2027-06-01T22:59:00.000Z",
    });
    expect(saved.is_configured).toBe(true);
    expect(saved.id).not.toBeNull();
    expect(saved.supervisor_assessment_due_utc).toBe("2027-06-01T22:59:00.000Z");
    expect(saved.updated_by_coordinator_id).toBe(seed.coordinatorId);
    expect(await getStructure(seed)).toEqual(saved);

    const rows = await audits(seed);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.previous_state_jsonb).toMatchObject({ is_configured: false });
    expect(rows[0]?.resulting_state_jsonb).toMatchObject({
      is_configured: true,
      supervisor_max_marks: "30.0000",
      supervisor_assessment_due_utc: "2027-06-01T22:59:00.000Z",
    });
    const outbox = await sql.query(
      `SELECT id FROM transactional_outbox_events WHERE institution_id = $1`,
      [seed.institutionId],
    );
    expect(outbox.rows).toHaveLength(0);

    // Identical PUT is a no-op: same wire, no second audit row.
    expect(
      await putStructure(seed, {
        ...BODY,
        supervisor_assessment_due_utc: "2027-06-01T22:59:00.000Z",
      }),
    ).toEqual(saved);
    expect(await audits(seed)).toHaveLength(1);
  });

  it("edit before any submission replaces criteria (decision 3)", async () => {
    const seed = await seedScope("AS2");
    await putStructure(seed);
    const edited = await putStructure(seed, {
      ...BODY,
      supervisor_criteria: [
        criterion("sup-a", "10.0000", 1),
        criterion("sup-b", "20.0000", 2),
      ],
    });
    expect(edited.supervisor_criteria).toHaveLength(2);
    expect(await audits(seed)).toHaveLength(2);
  });

  it("AC-F51-03: submitted supervisor assessment locks; is_locked materialises", async () => {
    const seed = await seedScope("AS3");
    const saved = await putStructure(seed);
    await sql.query(
      `INSERT INTO supervisor_assessments
         (institution_id, project_id, student_registration_id, student_user_id,
          supervisor_user_id, status, submitted_at)
       VALUES ($1, $2, $3, $4, $5, 'SUBMITTED', NOW())`,
      [seed.institutionId, seed.projectId, seed.registrationId, seed.studentId, seed.supervisorId],
    );
    // GET reports the effective lock before materialisation.
    expect((await getStructure(seed)).is_locked).toBe(true);
    const before = await sql.query<{ is_locked: boolean }>(
      `SELECT is_locked FROM assessment_structures WHERE id = $1`,
      [saved.id],
    );
    expect(firstRow(before.rows).is_locked).toBe(false);

    await expectCode(
      putStructure(seed, { ...BODY, pass_mark_threshold: "50.0000" }),
      "ASSESSMENT_STRUCTURE_LOCKED",
    );
    const after = await sql.query<{ is_locked: boolean }>(
      `SELECT is_locked FROM assessment_structures WHERE id = $1`,
      [saved.id],
    );
    expect(firstRow(after.rows).is_locked).toBe(true);
    // Identical PUT while locked is a no-op success; no new audit.
    expect((await putStructure(seed)).is_locked).toBe(true);
    expect(await audits(seed)).toHaveLength(1);
  });

  it("submitted examiner assessment also locks (FR-177)", async () => {
    const seed = await seedScope("AS4");
    await putStructure(seed);
    const examinerId = await seedUser(seed.institutionId, "EXAM");
    const appointment = await sql.query<{ id: string }>(
      `INSERT INTO examiner_appointments
         (institution_id, programme_id, academic_session_id, project_id,
          examiner_user_id, status, appointed_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE', $6) RETURNING id`,
      [seed.institutionId, seed.programmeId, seed.sessionId, seed.projectId, examinerId, seed.coordinatorId],
    );
    await sql.query(
      `INSERT INTO examiner_assessments
         (institution_id, project_id, examiner_appointment_id, examiner_user_id,
          status, submitted_at)
       VALUES ($1, $2, $3, $4, 'PUBLISHED_LOCKED', NOW())`,
      [seed.institutionId, seed.projectId, firstRow(appointment.rows).id, examinerId],
    );
    expect((await getStructure(seed)).is_locked).toBe(true);
    await expectCode(
      putStructure(seed, { ...BODY, final_rounding_mode: "NONE_EXACT" as UpdateAssessmentStructureBody["final_rounding_mode"] }),
      "ASSESSMENT_STRUCTURE_LOCKED",
    );
  });

  it("draft assessments do not lock the structure", async () => {
    const seed = await seedScope("AS5");
    await putStructure(seed);
    await sql.query(
      `INSERT INTO supervisor_assessments
         (institution_id, project_id, student_registration_id, student_user_id,
          supervisor_user_id, status)
       VALUES ($1, $2, $3, $4, $5, 'DRAFT')`,
      [seed.institutionId, seed.projectId, seed.registrationId, seed.studentId, seed.supervisorId],
    );
    expect((await getStructure(seed)).is_locked).toBe(false);
    const edited = await putStructure(seed, {
      ...BODY,
      final_rounding_mode: "ROUND_HALF_UP_INTEGER" as UpdateAssessmentStructureBody["final_rounding_mode"],
    });
    expect(edited.final_rounding_mode).toBe("ROUND_HALF_UP_INTEGER");
  });

  it("CLOSED session stays writable (decision 20); archived programme blocks", async () => {
    const closed = await seedScope("AS6", { sessionStatus: "CLOSED" });
    const saved = await putStructure(closed);
    expect(saved.academic_session_status).toBe("CLOSED");
    expect(saved.is_configured).toBe(true);

    const archived = await seedScope("AS7", { programmeStatus: "ARCHIVED" });
    await expectCode(putStructure(archived), "PROGRAMME_ARCHIVED");
    // Reads stay open.
    expect((await getStructure(archived)).is_configured).toBe(false);
  });

  it("IA/student denied; revoked appointment fails closed", async () => {
    const seed = await seedScope("AS8");
    await expectCode(
      getStructure(seed, { role: RoleCode.INSTITUTIONAL_ADMIN }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      putStructure(seed, BODY, { role: RoleCode.STUDENT, userId: seed.studentId }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await sql.query(
      `UPDATE coordinator_appointments SET status = 'ARCHIVED' WHERE id = $1`,
      [seed.appointmentId],
    );
    await expectCode(getStructure(seed), "OUT_OF_ASSIGNMENT_SCOPE");
    await expectCode(putStructure(seed), "OUT_OF_ASSIGNMENT_SCOPE");
  });
});
