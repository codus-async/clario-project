import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import type { InstitutionController } from "./institution.controller.js";
import { bulkImportUploadMiddleware } from "./institution-user-import.upload.js";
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
import {
  bulkImportUsersQuerySchema,
  createInstitutionUserBodySchema,
  deactivateInstitutionUserBodySchema,
  institutionUserIdParamsSchema,
  listInstitutionUsersQuerySchema,
  recoveryAssistBodySchema,
  replaceInstitutionUserRolesBodySchema,
  updateInstitutionUserBodySchema,
} from "./schemas/institution-users.schemas.js";
import {
  coordinatorAppointmentIdParamsSchema,
  createCoordinatorAppointmentBodySchema,
  createSupervisorBodySchema,
  listCoordinatorAppointmentsQuerySchema,
  listSupervisorsQuerySchema,
  revokeCoordinatorAppointmentBodySchema,
  supervisorIdParamsSchema,
  updateSupervisorBodySchema,
} from "./schemas/institution-assignments.schemas.js";

/**
 * F-09–F-16 institution routes (REST §4.1 Module B), mounted at
 * `/api/v1/institution` after the F-66 PEP (session, verified MFA, tenant,
 * subscription and confidentiality gates; each prefix is explicitly
 * classified non-confidential). The controller additionally requires the
 * INSTITUTIONAL_ADMIN role. No DELETE route anywhere: entities retire by
 * archive, sessions by closing, users by deactivation.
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

  router.get(
    "/users",
    createQueryValidator(listInstitutionUsersQuerySchema),
    controller.listUsers,
  );
  router.post(
    "/users",
    createBodyValidator(createInstitutionUserBodySchema),
    controller.createUser,
  );
  router.post(
    "/users/bulk-import",
    createQueryValidator(bulkImportUsersQuerySchema),
    bulkImportUploadMiddleware,
    controller.bulkImportUsers,
  );
  router.patch(
    "/users/:user_id",
    createParamsValidator(institutionUserIdParamsSchema),
    createBodyValidator(updateInstitutionUserBodySchema),
    controller.updateUser,
  );
  router.put(
    "/users/:user_id/roles",
    createParamsValidator(institutionUserIdParamsSchema),
    createBodyValidator(replaceInstitutionUserRolesBodySchema),
    controller.updateUserRoles,
  );
  router.post(
    "/users/:user_id/deactivate",
    createParamsValidator(institutionUserIdParamsSchema),
    createBodyValidator(deactivateInstitutionUserBodySchema),
    controller.deactivateUser,
  );
  router.post(
    "/users/:user_id/recovery-assist",
    createParamsValidator(institutionUserIdParamsSchema),
    createBodyValidator(recoveryAssistBodySchema),
    controller.recoveryAssist,
  );

  router.get(
    "/coordinator-appointments",
    createQueryValidator(listCoordinatorAppointmentsQuerySchema),
    controller.listCoordinatorAppointments,
  );
  router.post(
    "/coordinator-appointments",
    createBodyValidator(createCoordinatorAppointmentBodySchema),
    controller.createCoordinatorAppointment,
  );
  router.post(
    "/coordinator-appointments/:appointment_id/revoke",
    createParamsValidator(coordinatorAppointmentIdParamsSchema),
    createBodyValidator(revokeCoordinatorAppointmentBodySchema),
    controller.revokeCoordinatorAppointment,
  );

  router.get(
    "/supervisors",
    createQueryValidator(listSupervisorsQuerySchema),
    controller.listSupervisors,
  );
  router.post(
    "/supervisors",
    createBodyValidator(createSupervisorBodySchema),
    controller.createSupervisor,
  );
  router.patch(
    "/supervisors/:supervisor_record_id",
    createParamsValidator(supervisorIdParamsSchema),
    createBodyValidator(updateSupervisorBodySchema),
    controller.updateSupervisor,
  );

  return router;
}
