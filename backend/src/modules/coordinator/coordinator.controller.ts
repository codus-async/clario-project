import type { RequestHandler } from "express";

import { readCsvUploadText } from "../../infrastructure/csv-import/csv-upload.js";

import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import { RoleCode } from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { AllocationGroupService } from "./allocation-group.service.js";
import type { CohortStudentService } from "./cohort-student.service.js";
import { requireCoordinatorActor } from "./coordinator-scope.js";
import type {
  AddGroupMemberBody,
  AllocateIndividualBody,
  CreateGroupBody,
  GroupIdParams,
  GroupMemberParams,
  ListGroupsQuery,
  ProjectIdParams,
  RemoveGroupMemberBody,
  TransferGroupMemberBody,
  UpdateGroupSubmitterBody,
} from "./schemas/allocation-groups.schemas.js";
import type {
  BulkImportCohortStudentsQuery,
  CohortStudentIdParams,
  ListCohortStudentsQuery,
  RegisterCohortStudentBody,
  UpdateCohortStudentBody,
} from "./schemas/cohort-students.schemas.js";

/**
 * Slice 4 coordinator controller (REST Module C). The PEP has already
 * enforced session + verified MFA + tenant + subscription + appointment
 * binding + confidentiality (IA/PA denied, F-18); `requireCoordinatorActor`
 * additionally asserts the PROJECT_COORDINATOR active role bound to one
 * appointment (BR-03), and services re-load that appointment
 * in-transaction. No handler accepts programme/session from path or body.
 */
export interface CoordinatorController {
  listStudents: RequestHandler;
  registerStudent: RequestHandler;
  bulkImportStudents: RequestHandler;
  updateStudent: RequestHandler;
  removeStudent: RequestHandler;
  allocateIndividual: RequestHandler;
  listGroups: RequestHandler;
  createGroup: RequestHandler;
  getGroup: RequestHandler;
  updateGroupSubmitter: RequestHandler;
  addGroupMember: RequestHandler;
  removeGroupMember: RequestHandler;
  transferGroupMember: RequestHandler;
  getProjectGroup: RequestHandler;
}

export function createCoordinatorController(deps: {
  cohortStudentService: CohortStudentService;
  allocationGroupService: AllocationGroupService;
}): CoordinatorController {
  const cohortService = deps.cohortStudentService;
  const allocationService = deps.allocationGroupService;

  const listStudents: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query = getValidatedQuery<ListCohortStudentsQuery>(req);
    res.status(200).json(await cohortService.listStudents({ ...scope, query }));
  };

  const registerStudent: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<RegisterCohortStudentBody>(req);
    res
      .status(201)
      .json(await cohortService.registerStudent({ ...scope, body }));
  };

  const bulkImportStudents: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { dry_run } = getValidatedQuery<BulkImportCohortStudentsQuery>(req);
    const csvText = readCsvUploadText(req.file);
    const report = await cohortService.bulkImportStudents({
      ...scope,
      csvText,
      dryRun: dry_run,
    });
    if (dry_run) {
      // Preview: always the report; nothing was written.
      res.status(200).json(report);
      return;
    }
    if (!report.valid) {
      // Confirm step rejected atomically; the report rides as an RFC 9457
      // extension member, exactly as the F-13 bulk import.
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "The cohort import was rejected; no students were registered. See import_report for the per-row errors.",
        undefined,
        { import_report: report },
      );
    }
    res.status(201).json(report);
  };

  const updateStudent: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { registration_id } =
      getValidatedParams<CohortStudentIdParams>(req);
    const body = getValidatedBody<UpdateCohortStudentBody>(req);
    res.status(200).json(
      await cohortService.updateStudent({
        ...scope,
        registrationId: registration_id,
        body,
      }),
    );
  };

  const removeStudent: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { registration_id } =
      getValidatedParams<CohortStudentIdParams>(req);
    res.status(200).json(
      await cohortService.removeStudent({
        ...scope,
        registrationId: registration_id,
      }),
    );
  };

  const allocateIndividual: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<AllocateIndividualBody>(req);
    res
      .status(201)
      .json(await allocationService.allocateIndividual({ ...scope, body }));
  };

  const listGroups: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query = getValidatedQuery<ListGroupsQuery>(req);
    res.status(200).json(await allocationService.listGroups({ ...scope, query }));
  };

  const createGroup: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<CreateGroupBody>(req);
    res.status(201).json(await allocationService.createGroup({ ...scope, body }));
  };

  const getGroup: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id } = getValidatedParams<GroupIdParams>(req);
    res
      .status(200)
      .json(await allocationService.getGroup({ ...scope, groupId: group_id }));
  };

  const updateGroupSubmitter: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id } = getValidatedParams<GroupIdParams>(req);
    const body = getValidatedBody<UpdateGroupSubmitterBody>(req);
    res.status(200).json(
      await allocationService.updateGroupSubmitter({
        ...scope,
        groupId: group_id,
        body,
      }),
    );
  };

  const addGroupMember: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id } = getValidatedParams<GroupIdParams>(req);
    const body = getValidatedBody<AddGroupMemberBody>(req);
    res.status(200).json(
      await allocationService.addGroupMember({ ...scope, groupId: group_id, body }),
    );
  };

  const removeGroupMember: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id, registration_id } =
      getValidatedParams<GroupMemberParams>(req);
    const body = getValidatedBody<RemoveGroupMemberBody>(req);
    res.status(200).json(
      await allocationService.removeGroupMember({
        ...scope,
        groupId: group_id,
        registrationId: registration_id,
        body,
      }),
    );
  };

  const transferGroupMember: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id, registration_id } =
      getValidatedParams<GroupMemberParams>(req);
    const body = getValidatedBody<TransferGroupMemberBody>(req);
    res.status(200).json(
      await allocationService.transferGroupMember({
        ...scope,
        groupId: group_id,
        registrationId: registration_id,
        body,
      }),
    );
  };

  /**
   * `GET /projects/{project_id}/group` (FR-076): per-project roster for
   * group members, the assigned supervisor and the coordinator of scope.
   * The PEP has enforced session/tenant/confidentiality; relationship
   * authorization happens in the service via `loadProjectAccess`.
   */
  const getProjectGroup: RequestHandler = async (req, res) => {
    const context = req.tenantContext;
    const auth = req.authContext;
    if (context === undefined || auth === undefined || auth.institutionId === null) {
      throw new AppError(
        ERROR_CODES.UNAUTHORIZED_SESSION,
        "The request reached a project handler without a policy enforcement context.",
      );
    }
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const appointmentId =
      auth.activeRole === RoleCode.PROJECT_COORDINATOR
        ? requireCoordinatorActor(req).appointmentId
        : null;
    res.status(200).json(
      await allocationService.getProjectGroup({
        institutionId: auth.institutionId,
        tenantContext: context,
        actor: {
          userId: auth.userId,
          activeRole: auth.activeRole,
          ip: req.ip ?? null,
        },
        appointmentId,
        projectId: project_id,
      }),
    );
  };

  return {
    listStudents,
    registerStudent,
    bulkImportStudents,
    updateStudent,
    removeStudent,
    allocateIndividual,
    listGroups,
    createGroup,
    getGroup,
    updateGroupSubmitter,
    addGroupMember,
    removeGroupMember,
    transferGroupMember,
    getProjectGroup,
  };
}
