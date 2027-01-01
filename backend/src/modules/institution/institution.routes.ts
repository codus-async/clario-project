import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import type { InstitutionController } from "./institution.controller.js";
import {
  academicSessionIdParamsSchema,
  changeAcademicSessionStatusBodySchema,
  createAcademicSessionBodySchema,
  createDepartmentBodySchema,
  createFacultyBodySchema,
  createProgrammeBodySchema,
  departmentIdParamsSchema,
  facultyIdParamsSchema,
  listAcademicSessionsQuerySchema,
  listDepartmentsQuerySchema,
  listFacultiesQuerySchema,
  listProgrammesQuerySchema,
  programmeIdParamsSchema,
  updateDepartmentBodySchema,
  updateFacultyBodySchema,
  updateProgrammeBodySchema,
  updateTimezoneBodySchema,
} from "./schemas/institution-structure.schemas.js";

/**
 * F-09–F-12 institution structure routes (REST §4.1 Module B), mounted at
 * `/api/v1/institution` after the F-66 PEP (session, verified MFA, tenant,
 * subscription and confidentiality gates; each prefix is explicitly
 * classified non-confidential). The controller additionally requires the
 * INSTITUTIONAL_ADMIN role. No DELETE route anywhere: entities retire by
 * archive, sessions by closing.
 */
export function createInstitutionRouter(
  controller: InstitutionController,
): Router {
  const router: Router = Router();

  router.get("/profile", controller.getProfile);

  router.patch(
    "/timezone",
    createBodyValidator(updateTimezoneBodySchema),
    controller.updateTimezone,
  );

  router.get(
    "/faculties",
    createQueryValidator(listFacultiesQuerySchema),
    controller.listFaculties,
  );
  router.post(
    "/faculties",
    createBodyValidator(createFacultyBodySchema),
    controller.createFaculty,
  );
  router.patch(
    "/faculties/:faculty_id",
    createParamsValidator(facultyIdParamsSchema),
    createBodyValidator(updateFacultyBodySchema),
    controller.updateFaculty,
  );

  router.get(
    "/departments",
    createQueryValidator(listDepartmentsQuerySchema),
    controller.listDepartments,
  );
  router.post(
    "/departments",
    createBodyValidator(createDepartmentBodySchema),
    controller.createDepartment,
  );
  router.patch(
    "/departments/:department_id",
    createParamsValidator(departmentIdParamsSchema),
    createBodyValidator(updateDepartmentBodySchema),
    controller.updateDepartment,
  );

  router.get(
    "/programmes",
    createQueryValidator(listProgrammesQuerySchema),
    controller.listProgrammes,
  );
  router.post(
    "/programmes",
    createBodyValidator(createProgrammeBodySchema),
    controller.createProgramme,
  );
  router.patch(
    "/programmes/:programme_id",
    createParamsValidator(programmeIdParamsSchema),
    createBodyValidator(updateProgrammeBodySchema),
    controller.updateProgramme,
  );

  router.get(
    "/academic-sessions",
    createQueryValidator(listAcademicSessionsQuerySchema),
    controller.listAcademicSessions,
  );
  router.post(
    "/academic-sessions",
    createBodyValidator(createAcademicSessionBodySchema),
    controller.createAcademicSession,
  );
  router.post(
    "/academic-sessions/:academic_session_id/status",
    createParamsValidator(academicSessionIdParamsSchema),
    createBodyValidator(changeAcademicSessionStatusBodySchema),
    controller.changeAcademicSessionStatus,
  );

  return router;
}
