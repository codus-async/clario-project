import { RoleCode } from "@clario/shared-contracts";
import type { Request, RequestHandler } from "express";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import { readBulkImportCsvText } from "./institution-user-import.upload.js";
import type { InstitutionAssignmentService } from "./institution-assignment.service.js";
import type { InstitutionService } from "./institution.service.js";
import type { InstitutionUserService } from "./institution-user.service.js";
import type { InstitutionActor } from "./institution.types.js";
import type {
  AcademicSessionIdParams,
  ChangeAcademicSessionStatusBody,
  CreateAcademicSessionBody,
  CreateDepartmentBody,
  CreateFacultyBody,
  CreateProgrammeBody,
  DepartmentIdParams,
  FacultyIdParams,
  ListAcademicSessionsQuery,
  ListDepartmentsQuery,
  ListFacultiesQuery,
  ListProgrammesQuery,
  ProgrammeIdParams,
  UpdateDepartmentBody,
  UpdateFacultyBody,
  UpdateProgrammeBody,
  UpdateTimezoneBody,
} from "./schemas/institution-structure.schemas.js";
import type {
  BulkImportUsersQuery,
  CreateInstitutionUserBody,
  InstitutionUserIdParams,
  ListInstitutionUsersQuery,
  RecoveryAssistBody,
  ReplaceInstitutionUserRolesBody,
  UpdateInstitutionUserBody,
} from "./schemas/institution-users.schemas.js";
import type {
  CoordinatorAppointmentIdParams,
  CreateCoordinatorAppointmentBody,
  CreateSupervisorBody,
  ListCoordinatorAppointmentsQuery,
  ListSupervisorsQuery,
  RevokeCoordinatorAppointmentBody,
  SupervisorIdParams,
  UpdateSupervisorBody,
} from "./schemas/institution-assignments.schemas.js";

/**
 * F-09–F-16 institution controller (REST §4.1 Module B). The PEP
 * has already enforced session + verified MFA + tenant + subscription gates;
 * this layer additionally requires the INSTITUTIONAL_ADMIN active role and
 * always addresses the session's own tenant (BR-01) — no path or body field
 * can name another institution.
 */

function normalizeActorIp(ip: string | undefined): string | null {
  if (ip === undefined) {
    return null;
  }
  const first = ip.split(",")[0]?.trim();
  if (first === undefined || first.length === 0) {
    return null;
  }
  return first;
}

export interface InstitutionController {
  getProfile: RequestHandler;
  updateTimezone: RequestHandler;
  listFaculties: RequestHandler;
  createFaculty: RequestHandler;
  updateFaculty: RequestHandler;
  listDepartments: RequestHandler;
  createDepartment: RequestHandler;
  updateDepartment: RequestHandler;
  listProgrammes: RequestHandler;
  createProgramme: RequestHandler;
  updateProgramme: RequestHandler;
  listAcademicSessions: RequestHandler;
  createAcademicSession: RequestHandler;
  changeAcademicSessionStatus: RequestHandler;
  listUsers: RequestHandler;
  createUser: RequestHandler;
  bulkImportUsers: RequestHandler;
  updateUser: RequestHandler;
  updateUserRoles: RequestHandler;
  deactivateUser: RequestHandler;
  recoveryAssist: RequestHandler;
  listCoordinatorAppointments: RequestHandler;
  createCoordinatorAppointment: RequestHandler;
  revokeCoordinatorAppointment: RequestHandler;
  listSupervisors: RequestHandler;
  createSupervisor: RequestHandler;
  updateSupervisor: RequestHandler;
}

interface IaScope {
  institutionId: string;
  tenantContext: NonNullable<Request["tenantContext"]>;
  actor: InstitutionActor;
}

function requireInstitutionalAdmin(req: Request): IaScope {
  const context = req.tenantContext;
  const auth = req.authContext;
  if (context === undefined || auth === undefined) {
    throw new AppError(
      ERROR_CODES.UNAUTHORIZED_SESSION,
      "The request reached an institution handler without a policy enforcement context.",
    );
  }
  if (
    auth.activeRole !== RoleCode.INSTITUTIONAL_ADMIN ||
    auth.institutionId === null
  ) {
    throw new AppError(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "Institution routes require an active INSTITUTIONAL_ADMIN role (F-09–F-16).",
    );
  }
  return {
    institutionId: auth.institutionId,
    tenantContext: context,
    actor: {
      userId: auth.userId,
      activeRole: auth.activeRole,
      ip: normalizeActorIp(req.ip),
    },
  };
}

export function createInstitutionController(deps: {
  institutionService: InstitutionService;
  institutionUserService: InstitutionUserService;
  institutionAssignmentService: InstitutionAssignmentService;
}): InstitutionController {
  const service = deps.institutionService;
  const userService = deps.institutionUserService;
  const assignmentService = deps.institutionAssignmentService;

  const getProfile: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    res.status(200).json(await service.getProfile(scope));
  };

  const updateTimezone: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<UpdateTimezoneBody>(req);
    res.status(200).json(await service.updateTimezone({ ...scope, body }));
  };

  const listFaculties: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListFacultiesQuery>(req);
    res.status(200).json(await service.listFaculties({ ...scope, query }));
  };

  const createFaculty: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateFacultyBody>(req);
    res.status(201).json(await service.createFaculty({ ...scope, body }));
  };

  const updateFaculty: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { faculty_id } = getValidatedParams<FacultyIdParams>(req);
    const body = getValidatedBody<UpdateFacultyBody>(req);
    res
      .status(200)
      .json(await service.updateFaculty({ ...scope, facultyId: faculty_id, body }));
  };

  const listDepartments: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListDepartmentsQuery>(req);
    res.status(200).json(await service.listDepartments({ ...scope, query }));
  };

  const createDepartment: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateDepartmentBody>(req);
    res.status(201).json(await service.createDepartment({ ...scope, body }));
  };

  const updateDepartment: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { department_id } = getValidatedParams<DepartmentIdParams>(req);
    const body = getValidatedBody<UpdateDepartmentBody>(req);
    res.status(200).json(
      await service.updateDepartment({
        ...scope,
        departmentId: department_id,
        body,
      }),
    );
  };

  const listProgrammes: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListProgrammesQuery>(req);
    res.status(200).json(await service.listProgrammes({ ...scope, query }));
  };

  const createProgramme: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateProgrammeBody>(req);
    res.status(201).json(await service.createProgramme({ ...scope, body }));
  };

  const updateProgramme: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { programme_id } = getValidatedParams<ProgrammeIdParams>(req);
    const body = getValidatedBody<UpdateProgrammeBody>(req);
    res.status(200).json(
      await service.updateProgramme({ ...scope, programmeId: programme_id, body }),
    );
  };

  const listAcademicSessions: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListAcademicSessionsQuery>(req);
    res
      .status(200)
      .json(await service.listAcademicSessions({ ...scope, query }));
  };

  const createAcademicSession: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateAcademicSessionBody>(req);
    res
      .status(201)
      .json(await service.createAcademicSession({ ...scope, body }));
  };

  const changeAcademicSessionStatus: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { academic_session_id } =
      getValidatedParams<AcademicSessionIdParams>(req);
    const body = getValidatedBody<ChangeAcademicSessionStatusBody>(req);
    res.status(200).json(
      await service.changeAcademicSessionStatus({
        ...scope,
        academicSessionId: academic_session_id,
        body,
      }),
    );
  };

  const listUsers: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListInstitutionUsersQuery>(req);
    res.status(200).json(await userService.listUsers({ ...scope, query }));
  };

  const createUser: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateInstitutionUserBody>(req);
    res.status(201).json(await userService.createUser({ ...scope, body }));
  };

  const bulkImportUsers: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<BulkImportUsersQuery>(req);
    const csvText = readBulkImportCsvText(req.file);
    const report = await userService.bulkImportUsers({
      ...scope,
      csvText,
      dryRun: query.dry_run,
    });
    if (query.dry_run) {
      // Validation preview: a report either way, nothing was written.
      res.status(200).json(report);
      return;
    }
    if (!report.valid) {
      // Atomic rejection: RFC 9457 envelope with the per-row report as the
      // `import_report` extension member; nothing was imported.
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "Bulk import rejected: one or more rows are invalid and no users were imported. See import_report for per-row errors.",
        undefined,
        { import_report: report },
      );
    }
    res.status(201).json(report);
  };

  const updateUser: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { user_id } = getValidatedParams<InstitutionUserIdParams>(req);
    const body = getValidatedBody<UpdateInstitutionUserBody>(req);
    res
      .status(200)
      .json(await userService.updateUser({ ...scope, userId: user_id, body }));
  };

  const updateUserRoles: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { user_id } = getValidatedParams<InstitutionUserIdParams>(req);
    const body = getValidatedBody<ReplaceInstitutionUserRolesBody>(req);
    res
      .status(200)
      .json(
        await userService.updateUserRoles({
          ...scope,
          userId: user_id,
          body,
        }),
      );
  };

  const deactivateUser: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { user_id } = getValidatedParams<InstitutionUserIdParams>(req);
    res
      .status(200)
      .json(await userService.deactivateUser({ ...scope, userId: user_id }));
  };

  const recoveryAssist: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { user_id } = getValidatedParams<InstitutionUserIdParams>(req);
    const body = getValidatedBody<RecoveryAssistBody>(req);
    res
      .status(200)
      .json(
        await userService.recoveryAssist({ ...scope, userId: user_id, body }),
      );
  };

  const listCoordinatorAppointments: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListCoordinatorAppointmentsQuery>(req);
    res
      .status(200)
      .json(
        await assignmentService.listCoordinatorAppointments({
          ...scope,
          query,
        }),
      );
  };

  const createCoordinatorAppointment: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateCoordinatorAppointmentBody>(req);
    res
      .status(201)
      .json(
        await assignmentService.createCoordinatorAppointment({
          ...scope,
          body,
        }),
      );
  };

  const revokeCoordinatorAppointment: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { appointment_id } =
      getValidatedParams<CoordinatorAppointmentIdParams>(req);
    const body = getValidatedBody<RevokeCoordinatorAppointmentBody>(req);
    res
      .status(200)
      .json(
        await assignmentService.revokeCoordinatorAppointment({
          ...scope,
          appointmentId: appointment_id,
          body,
        }),
      );
  };

  const listSupervisors: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const query = getValidatedQuery<ListSupervisorsQuery>(req);
    res
      .status(200)
      .json(await assignmentService.listSupervisors({ ...scope, query }));
  };

  const createSupervisor: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const body = getValidatedBody<CreateSupervisorBody>(req);
    res
      .status(201)
      .json(await assignmentService.createSupervisor({ ...scope, body }));
  };

  const updateSupervisor: RequestHandler = async (req, res) => {
    const scope = requireInstitutionalAdmin(req);
    const { supervisor_record_id } =
      getValidatedParams<SupervisorIdParams>(req);
    const body = getValidatedBody<UpdateSupervisorBody>(req);
    res
      .status(200)
      .json(
        await assignmentService.updateSupervisor({
          ...scope,
          supervisorRecordId: supervisor_record_id,
          body,
        }),
      );
  };

  return {
    getProfile,
    updateTimezone,
    listFaculties,
    createFaculty,
    updateFaculty,
    listDepartments,
    createDepartment,
    updateDepartment,
    listProgrammes,
    createProgramme,
    updateProgramme,
    listAcademicSessions,
    createAcademicSession,
    changeAcademicSessionStatus,
    listUsers,
    createUser,
    bulkImportUsers,
    updateUser,
    updateUserRoles,
    deactivateUser,
    recoveryAssist,
    listCoordinatorAppointments,
    createCoordinatorAppointment,
    revokeCoordinatorAppointment,
    listSupervisors,
    createSupervisor,
    updateSupervisor,
  };
}
