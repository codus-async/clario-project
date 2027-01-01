import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { readdir, readFile } from "node:fs/promises";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PrismaPg } from "@prisma/adapter-pg";
import { DocumentCategory, RoleCode } from "@clario/shared-contracts";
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
import {
  BypassMalwareScanner,
  MalwareScannerUnavailableError,
  type MalwareScanner,
} from "../../../infrastructure/storage/malware-scanner.js";
import { DocumentService } from "../../../modules/workspace/document.service.js";
import type { WorkspaceActor } from "../../../modules/workspace/workspace.types.js";

/**
 * Slice 5 Step 0 document pipeline integration (F-76–F-78): store
 * round-trip with explicit PENDING_SCAN→CLEAN promotion, idempotent
 * retry, scanner fail-closed (no row, no bytes), infected rejection,
 * BR-08 upload authority, and download authorization — owner and
 * assigned supervisor allowed; coordinator metadata-only except
 * extension evidence (decision 6); former supervisor, IA, cross-tenant
 * and pending/infected denied, with FR-268 denied-attempt audits.
 */

const BACKEND_ROOT = fileURLToPath(new URL("../../../..", import.meta.url));
const MIGRATIONS_DIR = join(BACKEND_ROOT, "prisma", "migrations");
const POSTGRES_USER = "clario_admin";
const POSTGRES_PASSWORD = "clario_test_password";
const POSTGRES_DB = "clario";
const PDF_BYTES = Buffer.from("%PDF-1.7\n%chapter-one\n", "ascii");

let container: StartedTestContainer;
let sql: Client;
let db: PrismaClient;
let storageRoot: string;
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
  projectId: string;
  ownerId: string;
  supervisorId: string;
  formerSupervisorId: string;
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

async function seedProject(code: string): Promise<Seed> {
  const tag = uniq(code);
  const institution = await sql.query<{ id: string }>(
    `INSERT INTO institutions
       (name, code_slug, primary_contact_name, primary_contact_email, account_status)
     VALUES ($1, $2, 'Contact', $3, 'ACTIVE') RETURNING id`,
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
  const departmentId = firstRow(department.rows).id;
  const programme = await sql.query<{ id: string }>(
    `INSERT INTO programmes (institution_id, faculty_id, department_id, name, code, status)
     VALUES ($1, $2, $3, $4, $5, 'ACTIVE') RETURNING id`,
    [institutionId, firstRow(faculty.rows).id, departmentId, `Prog ${tag}`, tag.slice(0, 20)],
  );
  const programmeId = firstRow(programme.rows).id;
  const session = await sql.query<{ id: string }>(
    `INSERT INTO academic_sessions
       (institution_id, session_label, start_date, end_date, status)
     VALUES ($1, $2, '2026-09-01', '2027-06-30', 'ACTIVE') RETURNING id`,
    [institutionId, `2026/2027-${tag}`],
  );
  const sessionId = firstRow(session.rows).id;
  const project = await sql.query<{ id: string }>(
    `INSERT INTO projects (institution_id, programme_id, academic_session_id, project_type)
     VALUES ($1, $2, $3, 'INDIVIDUAL') RETURNING id`,
    [institutionId, programmeId, sessionId],
  );
  const projectId = firstRow(project.rows).id;
  const ownerId = await seedUser(institutionId, "OWNER");
  await sql.query(
    `INSERT INTO student_project_registrations
       (institution_id, programme_id, academic_session_id, student_user_id,
        matriculation_number, cohort_status, arrangement_type, project_id,
        registered_by_coordinator_id)
     VALUES ($1, $2, $3, $4, $5, 'ALLOCATED', 'INDIVIDUAL', $6, $7)`,
    [institutionId, programmeId, sessionId, ownerId, `${tag}/001`, projectId, adminId],
  );
  const supervisorId = await seedUser(institutionId, "SUPER");
  const formerSupervisorId = await seedUser(institutionId, "FORMER");
  for (const [userId, status] of [
    [supervisorId, "ACTIVE"],
    [formerSupervisorId, "REASSIGNED_HISTORICAL"],
  ] as const) {
    const record = await sql.query<{ id: string }>(
      `INSERT INTO supervisor_records
         (institution_id, user_id, primary_department_id, academic_title)
       VALUES ($1, $2, $3, 'Dr.') RETURNING id`,
      [institutionId, userId, departmentId],
    );
    await sql.query(
      `INSERT INTO project_supervision_history
         (institution_id, programme_id, academic_session_id, project_id,
          supervisor_user_id, supervisor_record_id, assignment_status,
          assigned_by_coordinator_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [institutionId, programmeId, sessionId, projectId, userId, firstRow(record.rows).id, status, adminId],
    );
  }
  const coordinatorId = await seedUser(institutionId, "COORD");
  const appointment = await sql.query<{ id: string }>(
    `INSERT INTO coordinator_appointments
       (institution_id, user_id, programme_id, academic_session_id, status, appointed_by_user_id)
     VALUES ($1, $2, $3, $4, 'ACTIVE', $5) RETURNING id`,
    [institutionId, coordinatorId, programmeId, sessionId, adminId],
  );
  return {
    institutionId,
    adminId,
    departmentId,
    programmeId,
    sessionId,
    projectId,
    ownerId,
    supervisorId,
    formerSupervisorId,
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

function makeService(scanner: MalwareScanner = new BypassMalwareScanner()) {
  return new DocumentService({
    dependencies: {
      runInTenantTransaction: (ctx, handler) =>
        withTenantTransaction(ctx, handler, { client: db }),
      auditWriter: { appendAuditRecord },
      storage: new LocalFsStorageAdapter({
        root: storageRoot,
        bucket: "clario-local",
        encryptionKeyRef: "local-filesystem-dev-only",
      }),
      malwareScanner: scanner,
    },
  });
}

async function writeUpload(name = "chapter.pdf", bytes = PDF_BYTES) {
  const filePath = join(storageRoot, `upload-${uniq("tmp")}-${name}`);
  await writeFile(filePath, bytes);
  return filePath;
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

beforeAll(async () => {
  storageRoot = await mkdtemp(join(os.tmpdir(), "clario-documents-"));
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
  await rm(storageRoot, { recursive: true, force: true });
}, 60_000);

describe("document store pipeline (F-76/F-78)", () => {
  it("stores, promotes PENDING_SCAN to CLEAN, audits without filename", async () => {
    const seed = await seedProject("STORE");
    const service = makeService();
    const stored = await service.storeDocument({
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.STUDENT),
      actor: actor(seed.ownerId, RoleCode.STUDENT),
      appointmentId: null,
      projectId: seed.projectId,
      documentCategory: DocumentCategory.MILESTONE_SUBMISSION,
      filePath: await writeUpload(),
      originalName: "Chapter One.pdf",
      idempotencyToken: uniq("token-store-"),
      isImmutableFormalVersion: true,
    });
    expect(stored.malware_scan_status).toBe("CLEAN");
    expect(stored.is_immutable_formal_version).toBe(true);
    expect(stored.idempotent_replay).toBe(false);

    const row = await sql.query<{
      malware_scan_status: string;
      storage_object_key: string;
    }>(
      `SELECT malware_scan_status, storage_object_key FROM storage_objects WHERE id = $1`,
      [stored.id],
    );
    expect(firstRow(row.rows).malware_scan_status).toBe("CLEAN");
    expect(firstRow(row.rows).storage_object_key).not.toContain("Chapter");

    const audit = await sql.query<{ resulting_state_jsonb: unknown }>(
      `SELECT resulting_state_jsonb FROM audit_logs
        WHERE action_code = 'DOCUMENT_STORED' AND target_entity_id = $1`,
      [stored.id],
    );
    expect(audit.rows).toHaveLength(1);
    expect(JSON.stringify(firstRow(audit.rows).resulting_state_jsonb)).not.toContain(
      "Chapter",
    );
  });

  it("idempotent retry returns the original; different content conflicts", async () => {
    const seed = await seedProject("IDEMP");
    const service = makeService();
    const token = uniq("token-idemp-");
    const command = {
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.STUDENT),
      actor: actor(seed.ownerId, RoleCode.STUDENT),
      appointmentId: null,
      projectId: seed.projectId,
      documentCategory: DocumentCategory.MILESTONE_SUBMISSION,
      originalName: "chapter.pdf",
      idempotencyToken: token,
    };
    const first = await service.storeDocument({
      ...command,
      filePath: await writeUpload(),
    });
    const retry = await service.storeDocument({
      ...command,
      filePath: await writeUpload(),
    });
    expect(retry.id).toBe(first.id);
    expect(retry.idempotent_replay).toBe(true);
    const count = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM storage_objects WHERE upload_idempotency_token = $1`,
      [token],
    );
    expect(firstRow(count.rows).n).toBe("1");

    await expectCode(
      service.storeDocument({
        ...command,
        filePath: await writeUpload(
          "other.pdf",
          Buffer.from("%PDF-1.7\ndifferent\n"),
        ),
      }),
      "VALIDATION_ERROR",
    );
  });

  it("scanner unavailable fails closed: no row written", async () => {
    const seed = await seedProject("FAILCLOSED");
    const service = makeService({
      scanFile: () =>
        Promise.reject(
          new MalwareScannerUnavailableError("scanner down (test)"),
        ),
    });
    const token = uniq("token-fail-");
    await expectCode(
      service.storeDocument({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.STUDENT),
        actor: actor(seed.ownerId, RoleCode.STUDENT),
        appointmentId: null,
        projectId: seed.projectId,
        documentCategory: DocumentCategory.MILESTONE_SUBMISSION,
        filePath: await writeUpload(),
        originalName: "chapter.pdf",
        idempotencyToken: token,
      }),
      "SERVICE_UNAVAILABLE",
    );
    const count = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM storage_objects WHERE upload_idempotency_token = $1`,
      [token],
    );
    expect(firstRow(count.rows).n).toBe("0");
  });

  it("infected verdict rejects and stores nothing", async () => {
    const seed = await seedProject("INFECTED");
    const service = makeService({
      scanFile: () =>
        Promise.resolve({
          status: "REJECTED_INFECTED" as const,
          signature: "Eicar-Test-Signature",
        }),
    });
    const token = uniq("token-infected-");
    await expectCode(
      service.storeDocument({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.STUDENT),
        actor: actor(seed.ownerId, RoleCode.STUDENT),
        appointmentId: null,
        projectId: seed.projectId,
        documentCategory: DocumentCategory.MILESTONE_SUBMISSION,
        filePath: await writeUpload(),
        originalName: "chapter.pdf",
        idempotencyToken: token,
      }),
      "MALICIOUS_FILE_DETECTED",
    );
    const count = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM storage_objects WHERE upload_idempotency_token = $1`,
      [token],
    );
    expect(firstRow(count.rows).n).toBe("0");
  });

  it("coordinator and supervisor cannot upload formal submissions", async () => {
    const seed = await seedProject("AUTHZUP");
    const service = makeService();
    await expectCode(
      service.storeDocument({
        institutionId: seed.institutionId,
        tenantContext: context(
          seed,
          RoleCode.PROJECT_COORDINATOR,
          seed.appointmentId,
        ),
        actor: actor(seed.coordinatorId, RoleCode.PROJECT_COORDINATOR),
        appointmentId: seed.appointmentId,
        projectId: seed.projectId,
        documentCategory: DocumentCategory.MILESTONE_SUBMISSION,
        filePath: await writeUpload(),
        originalName: "chapter.pdf",
        idempotencyToken: uniq("token-coord-"),
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      service.storeDocument({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.PROJECT_SUPERVISOR),
        actor: actor(seed.supervisorId, RoleCode.PROJECT_SUPERVISOR),
        appointmentId: null,
        projectId: seed.projectId,
        documentCategory: DocumentCategory.MILESTONE_SUBMISSION,
        filePath: await writeUpload(),
        originalName: "chapter.pdf",
        idempotencyToken: uniq("token-super-"),
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
  });
});

describe("authorised download (F-77, decision 6, FR-268)", () => {
  async function storedDocument(seed: Seed, category = DocumentCategory.MILESTONE_SUBMISSION) {
    const service = makeService();
    return service.storeDocument({
      institutionId: seed.institutionId,
      tenantContext: context(seed, RoleCode.STUDENT),
      actor: actor(seed.ownerId, RoleCode.STUDENT),
      appointmentId: null,
      projectId: seed.projectId,
      documentCategory: category,
      filePath: await writeUpload(),
      originalName: "chapter.pdf",
      idempotencyToken: uniq("token-dl-"),
    });
  }

  it("owner and assigned supervisor may download; bytes stream back", async () => {
    const seed = await seedProject("DLALLOW");
    const stored = await storedDocument(seed);
    const service = makeService();
    for (const [userId, role] of [
      [seed.ownerId, RoleCode.STUDENT],
      [seed.supervisorId, RoleCode.PROJECT_SUPERVISOR],
    ] as const) {
      const authorized = await service.authorizeDownload({
        institutionId: seed.institutionId,
        tenantContext: context(seed, role),
        actor: actor(userId, role),
        appointmentId: null,
        storageObjectId: stored.id,
      });
      const stream = await service.openDownloadStream(authorized.key);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      expect(Buffer.concat(chunks)).toEqual(PDF_BYTES);
    }
  });

  it("coordinator denied content but allowed extension evidence", async () => {
    const seed = await seedProject("DLCOORD");
    const submission = await storedDocument(seed);
    const evidence = await storedDocument(
      seed,
      DocumentCategory.EXTENSION_EVIDENCE,
    );
    const service = makeService();
    const coordinatorCommand = {
      institutionId: seed.institutionId,
      tenantContext: context(
        seed,
        RoleCode.PROJECT_COORDINATOR,
        seed.appointmentId,
      ),
      actor: actor(seed.coordinatorId, RoleCode.PROJECT_COORDINATOR),
      appointmentId: seed.appointmentId,
    };
    await expectCode(
      service.authorizeDownload({
        ...coordinatorCommand,
        storageObjectId: submission.id,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    const allowed = await service.authorizeDownload({
      ...coordinatorCommand,
      storageObjectId: evidence.id,
    });
    expect(allowed.storageObject.id).toBe(evidence.id);

    const deniedAudits = await sql.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs
        WHERE action_code = 'DOCUMENT_DOWNLOAD_DENIED'
          AND target_entity_id = $1 AND outcome = 'DENIED'`,
      [submission.id],
    );
    expect(firstRow(deniedAudits.rows).n).toBe("1");
  });

  it("former supervisor, IA and cross-tenant are denied", async () => {
    const seed = await seedProject("DLDENY");
    const other = await seedProject("DLOTHER");
    const stored = await storedDocument(seed);
    const service = makeService();
    await expectCode(
      service.authorizeDownload({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.PROJECT_SUPERVISOR),
        actor: actor(seed.formerSupervisorId, RoleCode.PROJECT_SUPERVISOR),
        appointmentId: null,
        storageObjectId: stored.id,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      service.authorizeDownload({
        institutionId: seed.institutionId,
        tenantContext: context(seed, RoleCode.INSTITUTIONAL_ADMIN),
        actor: actor(seed.adminId, RoleCode.INSTITUTIONAL_ADMIN),
        appointmentId: null,
        storageObjectId: stored.id,
      }),
      "OUT_OF_ASSIGNMENT_SCOPE",
    );
    await expectCode(
      service.authorizeDownload({
        institutionId: other.institutionId,
        tenantContext: context(other, RoleCode.STUDENT),
        actor: actor(other.ownerId, RoleCode.STUDENT),
        appointmentId: null,
        storageObjectId: stored.id,
      }),
      "RESOURCE_NOT_FOUND",
    );
  });

  it("PENDING_SCAN and REJECTED_INFECTED objects are never downloadable", async () => {
    const seed = await seedProject("DLPENDING");
    const stored = await storedDocument(seed);
    const service = makeService();
    for (const status of ["PENDING_SCAN", "REJECTED_INFECTED"]) {
      await sql.query(
        `UPDATE storage_objects SET malware_scan_status = $1 WHERE id = $2`,
        [status, stored.id],
      );
      await expectCode(
        service.authorizeDownload({
          institutionId: seed.institutionId,
          tenantContext: context(seed, RoleCode.STUDENT),
          actor: actor(seed.ownerId, RoleCode.STUDENT),
          appointmentId: null,
          storageObjectId: stored.id,
        }),
        "DOCUMENT_NOT_AVAILABLE",
      );
    }
  });
});
