import type { RequestHandler } from "express";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { readCsvUploadText } from "../../infrastructure/csv-import/csv-upload.js";

import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import type { CohortStudentService } from "./cohort-student.service.js";
import { requireCoordinatorActor } from "./coordinator-scope.js";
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
}

export function createCoordinatorController(deps: {
  cohortStudentService: CohortStudentService;
}): CoordinatorController {
  const cohortService = deps.cohortStudentService;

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

  return {
    listStudents,
    registerStudent,
    bulkImportStudents,
    updateStudent,
    removeStudent,
  };
}
