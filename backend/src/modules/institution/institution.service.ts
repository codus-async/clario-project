import {
  AcademicEntityStatus,
  AcademicSessionStatus,
} from "@clario/shared-contracts";

import {
  Prisma,
  type academic_entity_status_enum,
  type academic_session_status_enum,
} from "../../generated/prisma/client.js";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  AUDIT_ACTIONS,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import type { InstitutionDependencies } from "./deps.js";
import {
  serializeAcademicSession,
  serializeDepartment,
  serializeFaculty,
  serializeInstitutionProfile,
  serializeProgramme,
  type AcademicSessionRow,
  type DepartmentRow,
  type FacultyRow,
  type InstitutionProfileRow,
  type InstitutionStructureCounts,
  type ProgrammeRow,
} from "./institution.serializer.js";
import type {
  ChangeAcademicSessionStatusCommand,
  ChangeAcademicSessionStatusResult,
  CreateAcademicSessionCommand,
  CreateAcademicSessionResult,
  CreateDepartmentCommand,
  CreateDepartmentResult,
  CreateFacultyCommand,
  CreateFacultyResult,
  CreateProgrammeCommand,
  CreateProgrammeResult,
  GetProfileCommand,
  GetProfileResult,
  InstitutionActor,
  ListAcademicSessionsCommand,
  ListAcademicSessionsResult,
  ListDepartmentsCommand,
  ListDepartmentsResult,
  ListFacultiesCommand,
  ListFacultiesResult,
  ListProgrammesCommand,
  ListProgrammesResult,
  UpdateDepartmentCommand,
  UpdateDepartmentResult,
  UpdateFacultyCommand,
  UpdateFacultyResult,
  UpdateProgrammeCommand,
  UpdateProgrammeResult,
  UpdateTimezoneCommand,
  UpdateTimezoneResult,
} from "./institution.types.js";

type Tx = Prisma.TransactionClient;

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function notFound(entity: string): AppError {
  return new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, `${entity} not found.`);
}

/**
 * The tenant is the session's institution (BR-01); the PEP-built context
 * must agree, otherwise the request is denied before any query runs.
 */
function assertTenantScope(command: {
  institutionId: string;
  tenantContext: { institutionId: string | null; isPlatformAdmin: boolean };
}): void {
  if (
    command.tenantContext.isPlatformAdmin ||
    command.tenantContext.institutionId !== command.institutionId
  ) {
    throw new AppError(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "Institution structure routes operate on the session's own tenant only (BR-01).",
    );
  }
}

/**
 * Collects every diagnostic string a `P2002` may carry (Prisma 7 driver
 * adapter nests the database error), mirroring the F-02 plan service.
 */
function uniqueViolationHaystack(
  error: Prisma.PrismaClientKnownRequestError,
): string {
  const meta = (error.meta ?? {}) as Record<string, unknown>;
  const driverAdapterError = meta["driverAdapterError"] as
    | Record<string, unknown>
    | undefined;
  const cause = driverAdapterError?.["cause"] as
    | Record<string, unknown>
    | undefined;
  const rawTarget = meta["target"];
  const target = Array.isArray(rawTarget)
    ? rawTarget.map(String).join(",")
    : String(rawTarget ?? "");

  return [target, String(cause?.["originalMessage"] ?? ""), error.message]
    .join(" ")
    .toLowerCase();
}

/**
 * Backstop for the service-level uniqueness pre-checks: a concurrent writer
 * can still trip the DB constraints (citext code unique, case-insensitive
 * name index, session-label unique), which map to the same field errors.
 */
function uniqueViolationToFieldError(
  error: unknown,
  entity: string,
): AppError | null {
  if (
    !(
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    )
  ) {
    return null;
  }
  const haystack = uniqueViolationHaystack(error);
  if (haystack.includes("session_label")) {
    return validationError(
      "session_label",
      "An academic session with this label already exists in the institution.",
    );
  }
  if (haystack.includes("name")) {
    return validationError(
      "name",
      `A ${entity} with this name already exists in the institution.`,
    );
  }
  if (haystack.includes("code")) {
    return validationError(
      "code",
      `A ${entity} with this code already exists in the institution.`,
    );
  }
  return null;
}

function facultySnapshot(row: FacultyRow): Record<string, AuditStateSnapshot> {
  return {
    name: row.name,
    code: row.code,
    description: row.description,
    status: row.status,
  };
}

function departmentSnapshot(
  row: DepartmentRow,
): Record<string, AuditStateSnapshot> {
  return {
    faculty_id: row.faculty_id,
    name: row.name,
    code: row.code,
    description: row.description,
    status: row.status,
  };
}

function programmeSnapshot(
  row: ProgrammeRow,
): Record<string, AuditStateSnapshot> {
  return {
    faculty_id: row.faculty_id,
    department_id: row.department_id,
    name: row.name,
    code: row.code,
    degree_award_title: row.degree_award_title,
    status: row.status,
  };
}

function sessionSnapshot(
  row: AcademicSessionRow,
): Record<string, AuditStateSnapshot> {
  return {
    session_label: row.session_label,
    start_date: row.start_date.toISOString().slice(0, 10),
    end_date: row.end_date.toISOString().slice(0, 10),
    status: row.status,
    closed_at_utc: row.closed_at?.toISOString() ?? null,
    closed_by_user_id: row.closed_by_user_id,
  };
}

export interface InstitutionServiceDeps {
  dependencies: InstitutionDependencies;
}

/**
 * F-09–F-12 institutional structure (REST §4.1 Module B). Every operation
 * runs in the PEP tenant transaction, so forced RLS scopes the hierarchy
 * tables to the session's institution; `institution_id` filters are stated
 * explicitly as defence in depth. `institutions` itself is not RLS-scoped
 * (platform directory reads it), so profile/timezone address it strictly by
 * the session's institution id. Mutations append their audit record in the
 * same transaction (F-82, BR-28).
 */
export class InstitutionService {
  private readonly deps: InstitutionDependencies;

  constructor(deps: InstitutionServiceDeps) {
    this.deps = deps.dependencies;
  }

  private async audit(
    tx: Tx,
    input: {
      institutionId: string;
      actor: InstitutionActor;
      actionCode: (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
      targetEntityType: string;
      targetEntityId: string;
      programmeId?: string;
      academicSessionId?: string;
      previousState?: Record<string, AuditStateSnapshot>;
      resultingState?: Record<string, AuditStateSnapshot>;
    },
  ): Promise<void> {
    await this.deps.auditWriter.appendAuditRecord(tx, {
      institutionId: input.institutionId,
      programmeId: input.programmeId ?? null,
      academicSessionId: input.academicSessionId ?? null,
      actorUserId: input.actor.userId,
      actorRole: input.actor.activeRole,
      actorIp: input.actor.ip,
      actionCode: input.actionCode,
      targetEntityType: input.targetEntityType,
      targetEntityId: input.targetEntityId,
      ...(input.previousState !== undefined
        ? { previousState: input.previousState }
        : {}),
      ...(input.resultingState !== undefined
        ? { resultingState: input.resultingState }
        : {}),
      outcome: "SUCCESS",
    });
  }

  private async structureCounts(
    tx: Tx,
    institutionId: string,
  ): Promise<InstitutionStructureCounts> {
    const [faculty, department, programme, session] = await Promise.all([
      tx.faculties.count({ where: { institution_id: institutionId } }),
      tx.departments.count({ where: { institution_id: institutionId } }),
      tx.programmes.count({ where: { institution_id: institutionId } }),
      tx.academic_sessions.count({ where: { institution_id: institutionId } }),
    ]);
    return {
      faculty_count: faculty,
      department_count: department,
      programme_count: programme,
      academic_session_count: session,
    };
  }

  private async requireInstitution(
    tx: Tx,
    institutionId: string,
  ): Promise<InstitutionProfileRow> {
    const row = await tx.institutions.findUnique({
      where: { id: institutionId },
    });
    if (row === null) {
      throw notFound("Institution");
    }
    return row;
  }

  /** `GET /institution/profile` (FR-036 read half). */
  async getProfile(command: GetProfileCommand): Promise<GetProfileResult> {
    assertTenantScope(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const row = await this.requireInstitution(tx, command.institutionId);
        const counts = await this.structureCounts(tx, command.institutionId);
        return serializeInstitutionProfile(row, counts);
      },
    );
  }

  /** `PATCH /institution/timezone` (FR-036, BR-NEW-01). */
  async updateTimezone(
    command: UpdateTimezoneCommand,
  ): Promise<UpdateTimezoneResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const existing = await this.requireInstitution(tx, institutionId);
        const updated = await tx.institutions.update({
          where: { id: institutionId },
          data: {
            timezone_iana: body.timezone_iana,
            updated_by_actor_id: actor.userId,
            updated_at: new Date(),
          },
        });
        await this.audit(tx, {
          institutionId,
          actor,
          actionCode: AUDIT_ACTIONS.INSTITUTION_TIMEZONE_UPDATED,
          targetEntityType: "institutions",
          targetEntityId: institutionId,
          previousState: { timezone_iana: existing.timezone_iana },
          resultingState: { timezone_iana: updated.timezone_iana },
        });
        const counts = await this.structureCounts(tx, institutionId);
        return serializeInstitutionProfile(updated, counts);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Faculties (F-09)
  // -------------------------------------------------------------------------

  private async assertFacultyUnique(
    tx: Tx,
    institutionId: string,
    input: { name?: string; code?: string; excludeId?: string },
  ): Promise<void> {
    const exclude =
      input.excludeId !== undefined ? { id: { not: input.excludeId } } : {};
    if (input.name !== undefined) {
      const clash = await tx.faculties.findFirst({
        where: {
          institution_id: institutionId,
          name: { equals: input.name, mode: "insensitive" },
          ...exclude,
        },
        select: { id: true },
      });
      if (clash !== null) {
        throw validationError(
          "name",
          "A faculty with this name already exists in the institution (FR-026).",
        );
      }
    }
    if (input.code !== undefined) {
      const clash = await tx.faculties.findFirst({
        where: {
          institution_id: institutionId,
          code: { equals: input.code, mode: "insensitive" },
          ...exclude,
        },
        select: { id: true },
      });
      if (clash !== null) {
        throw validationError(
          "code",
          "A faculty with this code already exists in the institution (FR-026).",
        );
      }
    }
  }

  async listFaculties(
    command: ListFacultiesCommand,
  ): Promise<ListFacultiesResult> {
    assertTenantScope(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const rows = await tx.faculties.findMany({
          where: {
            institution_id: command.institutionId,
            ...(command.query.status !== undefined
              ? {
                  status: command.query
                    .status as academic_entity_status_enum,
                }
              : {}),
          },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        });
        const groups = await tx.departments.groupBy({
          by: ["faculty_id"],
          where: {
            institution_id: command.institutionId,
            status: AcademicEntityStatus.ACTIVE,
          },
          _count: { _all: true },
        });
        const counts = new Map(
          groups.map((group) => [group.faculty_id, group._count._all]),
        );
        return rows.map((row) =>
          serializeFaculty(row, counts.get(row.id) ?? 0),
        );
      },
    );
  }

  /** `POST /institution/faculties` (FR-025, AC-F09-01/02). */
  async createFaculty(
    command: CreateFacultyCommand,
  ): Promise<CreateFacultyResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          await this.assertFacultyUnique(tx, institutionId, {
            name: body.name,
            code: body.code,
          });
          const now = new Date();
          const created = await tx.faculties.create({
            data: {
              institution_id: institutionId,
              name: body.name,
              code: body.code,
              description: body.description ?? null,
              status: body.status as academic_entity_status_enum,
              created_by_user_id: actor.userId,
              created_at: now,
              updated_at: now,
            },
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.FACULTY_CREATED,
            targetEntityType: "faculties",
            targetEntityId: created.id,
            resultingState: facultySnapshot(created),
          });
          return serializeFaculty(created, 0);
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "faculty") ?? error;
    }
  }

  /** `PATCH /institution/faculties/{id}` (FR-027, AC-F09-03). */
  async updateFaculty(
    command: UpdateFacultyCommand,
  ): Promise<UpdateFacultyResult> {
    assertTenantScope(command);
    const { institutionId, actor, body, facultyId } = command;
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          const existing = await tx.faculties.findFirst({
            where: { id: facultyId, institution_id: institutionId },
          });
          if (existing === null) {
            throw notFound("Faculty");
          }
          await this.assertFacultyUnique(tx, institutionId, {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.code !== undefined ? { code: body.code } : {}),
            excludeId: facultyId,
          });

          const archiving =
            body.status === AcademicEntityStatus.ARCHIVED &&
            existing.status !== AcademicEntityStatus.ARCHIVED;
          if (archiving) {
            const activeDepartments = await tx.departments.count({
              where: {
                institution_id: institutionId,
                faculty_id: facultyId,
                status: AcademicEntityStatus.ACTIVE,
              },
            });
            if (activeDepartments > 0) {
              throw validationError(
                "status",
                "This faculty has active departments; archive or reassign the child departments first (FR-027).",
              );
            }
          }

          const data: Prisma.facultiesUncheckedUpdateInput = {
            updated_at: new Date(),
          };
          if (body.name !== undefined) data.name = body.name;
          if (body.code !== undefined) data.code = body.code;
          if (body.description !== undefined) {
            data.description = body.description;
          }
          if (body.status !== undefined) {
            data.status = body.status as academic_entity_status_enum;
          }
          const updated = await tx.faculties.update({
            where: { id: facultyId },
            data,
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: archiving
              ? AUDIT_ACTIONS.FACULTY_ARCHIVED
              : AUDIT_ACTIONS.FACULTY_UPDATED,
            targetEntityType: "faculties",
            targetEntityId: facultyId,
            previousState: facultySnapshot(existing),
            resultingState: facultySnapshot(updated),
          });
          const activeDepartments = await tx.departments.count({
            where: {
              institution_id: institutionId,
              faculty_id: facultyId,
              status: AcademicEntityStatus.ACTIVE,
            },
          });
          return serializeFaculty(updated, activeDepartments);
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "faculty") ?? error;
    }
  }

  // -------------------------------------------------------------------------
  // Departments (F-10)
  // -------------------------------------------------------------------------

  private async assertDepartmentUnique(
    tx: Tx,
    institutionId: string,
    input: { name?: string; code?: string; excludeId?: string },
  ): Promise<void> {
    const exclude =
      input.excludeId !== undefined ? { id: { not: input.excludeId } } : {};
    if (input.name !== undefined) {
      const clash = await tx.departments.findFirst({
        where: {
          institution_id: institutionId,
          name: { equals: input.name, mode: "insensitive" },
          ...exclude,
        },
        select: { id: true },
      });
      if (clash !== null) {
        throw validationError(
          "name",
          "A department with this name already exists in the institution (FR-029).",
        );
      }
    }
    if (input.code !== undefined) {
      const clash = await tx.departments.findFirst({
        where: {
          institution_id: institutionId,
          code: { equals: input.code, mode: "insensitive" },
          ...exclude,
        },
        select: { id: true },
      });
      if (clash !== null) {
        throw validationError(
          "code",
          "A department with this code already exists in the institution (FR-029).",
        );
      }
    }
  }

  /** Parent Faculty must exist in-tenant and be ACTIVE (FR-028, AC-F10-02). */
  private async requireActiveFaculty(
    tx: Tx,
    institutionId: string,
    facultyId: string,
  ): Promise<FacultyRow> {
    const faculty = await tx.faculties.findFirst({
      where: { id: facultyId, institution_id: institutionId },
    });
    if (faculty === null) {
      throw validationError(
        "faculty_id",
        "Parent faculty not found in this institution (FR-028).",
      );
    }
    if (faculty.status !== AcademicEntityStatus.ACTIVE) {
      throw validationError(
        "faculty_id",
        "Parent faculty is archived; departments can only be created or moved under an active faculty (AC-F10-02).",
      );
    }
    return faculty;
  }

  async listDepartments(
    command: ListDepartmentsCommand,
  ): Promise<ListDepartmentsResult> {
    assertTenantScope(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const rows = await tx.departments.findMany({
          where: {
            institution_id: command.institutionId,
            ...(command.query.status !== undefined
              ? {
                  status: command.query
                    .status as academic_entity_status_enum,
                }
              : {}),
            ...(command.query.faculty_id !== undefined
              ? { faculty_id: command.query.faculty_id }
              : {}),
          },
          include: { faculties: { select: { name: true } } },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        });
        const groups = await tx.programmes.groupBy({
          by: ["department_id"],
          where: {
            institution_id: command.institutionId,
            status: AcademicEntityStatus.ACTIVE,
          },
          _count: { _all: true },
        });
        const counts = new Map(
          groups.map((group) => [group.department_id, group._count._all]),
        );
        return rows.map((row) =>
          serializeDepartment(row, row.faculties.name, counts.get(row.id) ?? 0),
        );
      },
    );
  }

  /** `POST /institution/departments` (FR-028, AC-F10-01/02). */
  async createDepartment(
    command: CreateDepartmentCommand,
  ): Promise<CreateDepartmentResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          const faculty = await this.requireActiveFaculty(
            tx,
            institutionId,
            body.faculty_id,
          );
          await this.assertDepartmentUnique(tx, institutionId, {
            name: body.name,
            code: body.code,
          });
          const now = new Date();
          const created = await tx.departments.create({
            data: {
              institution_id: institutionId,
              faculty_id: faculty.id,
              name: body.name,
              code: body.code,
              description: body.description ?? null,
              status: body.status as academic_entity_status_enum,
              created_by_user_id: actor.userId,
              created_at: now,
              updated_at: now,
            },
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.DEPARTMENT_CREATED,
            targetEntityType: "departments",
            targetEntityId: created.id,
            resultingState: departmentSnapshot(created),
          });
          return serializeDepartment(created, faculty.name, 0);
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "department") ?? error;
    }
  }

  /** `PATCH /institution/departments/{id}` (FR-030). */
  async updateDepartment(
    command: UpdateDepartmentCommand,
  ): Promise<UpdateDepartmentResult> {
    assertTenantScope(command);
    const { institutionId, actor, body, departmentId } = command;
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          const existing = await tx.departments.findFirst({
            where: { id: departmentId, institution_id: institutionId },
            include: { faculties: { select: { name: true } } },
          });
          if (existing === null) {
            throw notFound("Department");
          }
          await this.assertDepartmentUnique(tx, institutionId, {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.code !== undefined ? { code: body.code } : {}),
            excludeId: departmentId,
          });

          let facultyName = existing.faculties.name;
          const reassigning =
            body.faculty_id !== undefined &&
            body.faculty_id !== existing.faculty_id;
          if (reassigning && body.faculty_id !== undefined) {
            const faculty = await this.requireActiveFaculty(
              tx,
              institutionId,
              body.faculty_id,
            );
            facultyName = faculty.name;
          }

          const archiving =
            body.status === AcademicEntityStatus.ARCHIVED &&
            existing.status !== AcademicEntityStatus.ARCHIVED;
          if (archiving) {
            const activeProgrammes = await tx.programmes.count({
              where: {
                institution_id: institutionId,
                department_id: departmentId,
                status: AcademicEntityStatus.ACTIVE,
              },
            });
            if (activeProgrammes > 0) {
              throw validationError(
                "status",
                "This department has active programmes; archive or reassign the child programmes first (FR-030).",
              );
            }
          }

          const data: Prisma.departmentsUncheckedUpdateInput = {
            updated_at: new Date(),
          };
          if (body.faculty_id !== undefined) data.faculty_id = body.faculty_id;
          if (body.name !== undefined) data.name = body.name;
          if (body.code !== undefined) data.code = body.code;
          if (body.description !== undefined) {
            data.description = body.description;
          }
          if (body.status !== undefined) {
            data.status = body.status as academic_entity_status_enum;
          }
          const updated = await tx.departments.update({
            where: { id: departmentId },
            data,
          });

          if (reassigning && body.faculty_id !== undefined) {
            // Programmes denormalise faculty_id; keep it in step with the
            // department's new parent in the same transaction (FR-031).
            await tx.programmes.updateMany({
              where: {
                institution_id: institutionId,
                department_id: departmentId,
              },
              data: { faculty_id: body.faculty_id, updated_at: new Date() },
            });
          }

          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: archiving
              ? AUDIT_ACTIONS.DEPARTMENT_ARCHIVED
              : AUDIT_ACTIONS.DEPARTMENT_UPDATED,
            targetEntityType: "departments",
            targetEntityId: departmentId,
            previousState: departmentSnapshot(existing),
            resultingState: departmentSnapshot(updated),
          });
          const activeProgrammes = await tx.programmes.count({
            where: {
              institution_id: institutionId,
              department_id: departmentId,
              status: AcademicEntityStatus.ACTIVE,
            },
          });
          return serializeDepartment(updated, facultyName, activeProgrammes);
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "department") ?? error;
    }
  }

  // -------------------------------------------------------------------------
  // Programmes (F-11)
  // -------------------------------------------------------------------------

  private async assertProgrammeUnique(
    tx: Tx,
    institutionId: string,
    input: { name?: string; code?: string; excludeId?: string },
  ): Promise<void> {
    const exclude =
      input.excludeId !== undefined ? { id: { not: input.excludeId } } : {};
    if (input.name !== undefined) {
      const clash = await tx.programmes.findFirst({
        where: {
          institution_id: institutionId,
          name: { equals: input.name, mode: "insensitive" },
          ...exclude,
        },
        select: { id: true },
      });
      if (clash !== null) {
        throw validationError(
          "name",
          "A programme with this name already exists in the institution (FR-032).",
        );
      }
    }
    if (input.code !== undefined) {
      const clash = await tx.programmes.findFirst({
        where: {
          institution_id: institutionId,
          code: { equals: input.code, mode: "insensitive" },
          ...exclude,
        },
        select: { id: true },
      });
      if (clash !== null) {
        throw validationError(
          "code",
          "A programme with this code already exists in the institution (FR-032).",
        );
      }
    }
  }

  /** Parent Department must exist in-tenant and be ACTIVE (FR-031). */
  private async requireActiveDepartment(
    tx: Tx,
    institutionId: string,
    departmentId: string,
  ): Promise<DepartmentRow & { faculties: { name: string } }> {
    const department = await tx.departments.findFirst({
      where: { id: departmentId, institution_id: institutionId },
      include: { faculties: { select: { name: true } } },
    });
    if (department === null) {
      throw validationError(
        "department_id",
        "Parent department not found in this institution (FR-031).",
      );
    }
    if (department.status !== AcademicEntityStatus.ACTIVE) {
      throw validationError(
        "department_id",
        "Parent department is archived; programmes can only be created or moved under an active department (FR-031).",
      );
    }
    return department;
  }

  async listProgrammes(
    command: ListProgrammesCommand,
  ): Promise<ListProgrammesResult> {
    assertTenantScope(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const rows = await tx.programmes.findMany({
          where: {
            institution_id: command.institutionId,
            ...(command.query.status !== undefined
              ? {
                  status: command.query
                    .status as academic_entity_status_enum,
                }
              : {}),
            ...(command.query.department_id !== undefined
              ? { department_id: command.query.department_id }
              : {}),
            ...(command.query.faculty_id !== undefined
              ? { faculty_id: command.query.faculty_id }
              : {}),
          },
          include: {
            departments: { select: { name: true } },
            faculties: { select: { name: true } },
          },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        });
        return rows.map((row) =>
          serializeProgramme(row, {
            facultyName: row.faculties.name,
            departmentName: row.departments.name,
          }),
        );
      },
    );
  }

  /** `POST /institution/programmes` (FR-031, AC-F11-01). */
  async createProgramme(
    command: CreateProgrammeCommand,
  ): Promise<CreateProgrammeResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          const department = await this.requireActiveDepartment(
            tx,
            institutionId,
            body.department_id,
          );
          await this.assertProgrammeUnique(tx, institutionId, {
            name: body.name,
            code: body.code,
          });
          const now = new Date();
          const created = await tx.programmes.create({
            data: {
              institution_id: institutionId,
              // Derived from the parent Department, never client input.
              faculty_id: department.faculty_id,
              department_id: department.id,
              name: body.name,
              code: body.code,
              degree_award_title: body.degree_award_title ?? null,
              project_guidelines_markdown:
                body.project_guidelines_markdown ?? null,
              status: body.status as academic_entity_status_enum,
              created_by_user_id: actor.userId,
              created_at: now,
              updated_at: now,
            },
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.PROGRAMME_CREATED,
            targetEntityType: "programmes",
            targetEntityId: created.id,
            programmeId: created.id,
            resultingState: programmeSnapshot(created),
          });
          return serializeProgramme(created, {
            facultyName: department.faculties.name,
            departmentName: department.name,
          });
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "programme") ?? error;
    }
  }

  /** `PATCH /institution/programmes/{id}` (FR-031–FR-033, AC-F11-02). */
  async updateProgramme(
    command: UpdateProgrammeCommand,
  ): Promise<UpdateProgrammeResult> {
    assertTenantScope(command);
    const { institutionId, actor, body, programmeId } = command;
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          const existing = await tx.programmes.findFirst({
            where: { id: programmeId, institution_id: institutionId },
            include: {
              departments: { select: { name: true } },
              faculties: { select: { name: true } },
            },
          });
          if (existing === null) {
            throw notFound("Programme");
          }
          await this.assertProgrammeUnique(tx, institutionId, {
            ...(body.name !== undefined ? { name: body.name } : {}),
            ...(body.code !== undefined ? { code: body.code } : {}),
            excludeId: programmeId,
          });

          let facultyName = existing.faculties.name;
          let departmentName = existing.departments.name;
          let derivedFacultyId: string | undefined;
          if (
            body.department_id !== undefined &&
            body.department_id !== existing.department_id
          ) {
            const department = await this.requireActiveDepartment(
              tx,
              institutionId,
              body.department_id,
            );
            facultyName = department.faculties.name;
            departmentName = department.name;
            derivedFacultyId = department.faculty_id;
          }

          const archiving =
            body.status === AcademicEntityStatus.ARCHIVED &&
            existing.status !== AcademicEntityStatus.ARCHIVED;
          if (archiving) {
            const activeAppointments =
              await tx.coordinator_appointments.count({
                where: {
                  institution_id: institutionId,
                  programme_id: programmeId,
                  status: AcademicEntityStatus.ACTIVE,
                },
              });
            if (activeAppointments > 0) {
              throw validationError(
                "status",
                "This programme has active coordinator appointments; revoke them before archiving (FR-033).",
              );
            }
            const activeSessionProjects = await tx.projects.count({
              where: {
                institution_id: institutionId,
                programme_id: programmeId,
                academic_sessions: {
                  status: AcademicSessionStatus.ACTIVE,
                },
              },
            });
            if (activeSessionProjects > 0) {
              throw validationError(
                "status",
                "This programme has student project records in an active academic session and cannot be archived (FR-033, AC-F11-02).",
              );
            }
            // Slice 4 Step 6 (F-18 hardening): a registered-but-
            // unallocated cohort in an ACTIVE session blocks archiving
            // even when no project exists yet and every coordinator
            // appointment has been revoked. UPCOMING-session
            // registrations do not block (plan Step 6 says ACTIVE).
            const activeSessionRegistrations =
              await tx.student_project_registrations.count({
                where: {
                  institution_id: institutionId,
                  programme_id: programmeId,
                  academic_sessions: {
                    status: AcademicSessionStatus.ACTIVE,
                  },
                },
              });
            if (activeSessionRegistrations > 0) {
              throw validationError(
                "status",
                "This programme has cohort registrations in an active academic session and cannot be archived (FR-033, AC-F11-02).",
              );
            }
          }

          const data: Prisma.programmesUncheckedUpdateInput = {
            updated_at: new Date(),
          };
          if (body.department_id !== undefined) {
            data.department_id = body.department_id;
            if (derivedFacultyId !== undefined) {
              data.faculty_id = derivedFacultyId;
            }
          }
          if (body.name !== undefined) data.name = body.name;
          if (body.code !== undefined) data.code = body.code;
          if (body.degree_award_title !== undefined) {
            data.degree_award_title = body.degree_award_title;
          }
          if (body.project_guidelines_markdown !== undefined) {
            data.project_guidelines_markdown =
              body.project_guidelines_markdown;
          }
          if (body.status !== undefined) {
            data.status = body.status as academic_entity_status_enum;
          }
          const updated = await tx.programmes.update({
            where: { id: programmeId },
            data,
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: archiving
              ? AUDIT_ACTIONS.PROGRAMME_ARCHIVED
              : AUDIT_ACTIONS.PROGRAMME_UPDATED,
            targetEntityType: "programmes",
            targetEntityId: programmeId,
            programmeId,
            previousState: programmeSnapshot(existing),
            resultingState: programmeSnapshot(updated),
          });
          return serializeProgramme(updated, { facultyName, departmentName });
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "programme") ?? error;
    }
  }

  // -------------------------------------------------------------------------
  // Academic sessions (F-12)
  // -------------------------------------------------------------------------

  async listAcademicSessions(
    command: ListAcademicSessionsCommand,
  ): Promise<ListAcademicSessionsResult> {
    assertTenantScope(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const institution = await this.requireInstitution(
          tx,
          command.institutionId,
        );
        const rows = await tx.academic_sessions.findMany({
          where: {
            institution_id: command.institutionId,
            ...(command.query.status !== undefined
              ? {
                  status: command.query
                    .status as academic_session_status_enum,
                }
              : {}),
          },
          orderBy: [{ start_date: "desc" }, { id: "desc" }],
        });
        return rows.map((row) =>
          serializeAcademicSession(row, institution.timezone_iana),
        );
      },
    );
  }

  /**
   * `POST /institution/academic-sessions` (FR-034/FR-035, AC-F12-01/02).
   * Multiple ACTIVE sessions and overlapping ranges are allowed (approved
   * Slice 3 default); the label is unique per institution.
   */
  async createAcademicSession(
    command: CreateAcademicSessionCommand,
  ): Promise<CreateAcademicSessionResult> {
    assertTenantScope(command);
    const { institutionId, actor, body } = command;
    if (body.end_date <= body.start_date) {
      throw validationError(
        "end_date",
        "end_date must be strictly after start_date (FR-035).",
      );
    }
    try {
      return await this.deps.runInTenantTransaction(
        command.tenantContext,
        async (tx) => {
          const institution = await this.requireInstitution(tx, institutionId);
          const clash = await tx.academic_sessions.findFirst({
            where: {
              institution_id: institutionId,
              session_label: body.session_label,
            },
            select: { id: true },
          });
          if (clash !== null) {
            throw validationError(
              "session_label",
              "An academic session with this label already exists in the institution (FR-034).",
            );
          }
          const now = new Date();
          const created = await tx.academic_sessions.create({
            data: {
              institution_id: institutionId,
              session_label: body.session_label,
              start_date: new Date(`${body.start_date}T00:00:00.000Z`),
              end_date: new Date(`${body.end_date}T00:00:00.000Z`),
              status: body.status as academic_session_status_enum,
              created_at: now,
              updated_at: now,
            },
          });
          await this.audit(tx, {
            institutionId,
            actor,
            actionCode: AUDIT_ACTIONS.ACADEMIC_SESSION_CREATED,
            targetEntityType: "academic_sessions",
            targetEntityId: created.id,
            academicSessionId: created.id,
            resultingState: sessionSnapshot(created),
          });
          return serializeAcademicSession(created, institution.timezone_iana);
        },
      );
    } catch (error) {
      throw uniqueViolationToFieldError(error, "academic session") ?? error;
    }
  }

  /**
   * `POST /institution/academic-sessions/{id}/status` (FR-037).
   * UPCOMING → ACTIVE → CLOSED only; CLOSED is terminal (no reopen) and
   * records who closed it and when.
   */
  async changeAcademicSessionStatus(
    command: ChangeAcademicSessionStatusCommand,
  ): Promise<ChangeAcademicSessionStatusResult> {
    assertTenantScope(command);
    const { institutionId, actor, body, academicSessionId } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const institution = await this.requireInstitution(tx, institutionId);
        const existing = await tx.academic_sessions.findFirst({
          where: { id: academicSessionId, institution_id: institutionId },
        });
        if (existing === null) {
          throw notFound("Academic session");
        }

        const target = body.status;
        const allowed =
          (existing.status === AcademicSessionStatus.UPCOMING &&
            target === AcademicSessionStatus.ACTIVE) ||
          (existing.status === AcademicSessionStatus.ACTIVE &&
            target === AcademicSessionStatus.CLOSED);
        if (!allowed) {
          throw validationError(
            "status",
            existing.status === AcademicSessionStatus.CLOSED
              ? "A closed academic session is read-only and cannot be reopened (FR-037)."
              : `Academic sessions transition UPCOMING → ACTIVE → CLOSED only; ${existing.status} → ${target} is not allowed (FR-037).`,
          );
        }

        const now = new Date();
        const updated = await tx.academic_sessions.update({
          where: { id: academicSessionId },
          data: {
            status: target as academic_session_status_enum,
            updated_at: now,
            ...(target === AcademicSessionStatus.CLOSED
              ? { closed_at: now, closed_by_user_id: actor.userId }
              : {}),
          },
        });
        await this.audit(tx, {
          institutionId,
          actor,
          actionCode:
            target === AcademicSessionStatus.CLOSED
              ? AUDIT_ACTIONS.ACADEMIC_SESSION_CLOSED
              : AUDIT_ACTIONS.ACADEMIC_SESSION_ACTIVATED,
          targetEntityType: "academic_sessions",
          targetEntityId: academicSessionId,
          academicSessionId,
          previousState: sessionSnapshot(existing),
          resultingState: sessionSnapshot(updated),
        });
        return serializeAcademicSession(updated, institution.timezone_iana);
      },
    );
  }
}
