import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import type { PlatformController } from "./platform.controller.js";
import {
  changeInstitutionStatusBodySchema,
  createInstitutionBodySchema,
  initiateArchiveExportBodySchema,
  institutionIdParamsSchema,
  listInstitutionsQuerySchema,
  updateInstitutionBodySchema,
} from "./schemas/institution.schemas.js";

/**
 * F-01 platform-administration routes (REST §3 Module A). The router is mounted
 * after the F-66 Policy Enforcement Point, which has already enforced
 * `active_role = PLATFORM_ADMIN` and a verified MFA session (D1). Bodies,
 * queries and path parameters are validated with the module's strict Zod
 * schemas before the controller runs.
 */
export function createPlatformRouter(controller: PlatformController): Router {
  const router: Router = Router();

  router.get(
    "/institutions",
    createQueryValidator(listInstitutionsQuerySchema),
    controller.listInstitutions,
  );

  router.post(
    "/institutions",
    createBodyValidator(createInstitutionBodySchema),
    controller.createInstitution,
  );

  router.get(
    "/institutions/:institution_id",
    createParamsValidator(institutionIdParamsSchema),
    controller.getInstitution,
  );

  router.patch(
    "/institutions/:institution_id",
    createParamsValidator(institutionIdParamsSchema),
    createBodyValidator(updateInstitutionBodySchema),
    controller.updateInstitution,
  );

  router.post(
    "/institutions/:institution_id/status",
    createParamsValidator(institutionIdParamsSchema),
    createBodyValidator(changeInstitutionStatusBodySchema),
    controller.changeInstitutionStatus,
  );

  router.post(
    "/institutions/:institution_id/exports",
    createParamsValidator(institutionIdParamsSchema),
    createBodyValidator(initiateArchiveExportBodySchema),
    controller.initiateArchiveExport,
  );

  return router;
}
