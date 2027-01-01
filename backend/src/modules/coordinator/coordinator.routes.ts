import { BULK_COHORT_IMPORT_MAX_FILE_BYTES } from "@clario/shared-contracts";
import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import { createCsvUploadMiddleware } from "../../infrastructure/csv-import/csv-upload.js";
import type { CoordinatorController } from "./coordinator.controller.js";
import {
  bulkImportCohortStudentsQuerySchema,
  cohortStudentIdParamsSchema,
  listCohortStudentsQuerySchema,
  registerCohortStudentBodySchema,
  removeCohortStudentBodySchema,
  updateCohortStudentBodySchema,
} from "./schemas/cohort-students.schemas.js";

/**
 * Slice 4 route surfaces (REST Modules C/D), mounted after the F-66 PEP:
 *
 * - `/api/v1/coordinator` — coordinator cohort/allocation/supervision
 *   routes (Steps 1–3, 5–6). PEP gate 4 requires the appointment header
 *   bound to the session scope (BR-03), gate 3 enforces verified MFA, and
 *   the whole prefix is classified confidential so IA/PA contexts are
 *   denied before any handler (F-18, BR-25). Controllers additionally
 *   assert the PROJECT_COORDINATOR role via `requireCoordinatorActor` and
 *   re-load scope in-transaction via `loadCoordinatorScope`.
 * - `/api/v1/projects` — student/supervisor project routes (topic
 *   proposals in Step 4). Topic-proposal subroutes are classified
 *   confidential; every handler resolves per-project access via
 *   `loadProjectAccess` (SEC-11/SEC-12). Serializers on any
 *   metadata-shaped route must never expose `approved_topic_title`, topic
 *   status or other academic content (the `/projects` prefix is
 *   non-confidential metadata in the PEP, FR-230).
 *
 * Step 1 (F-19) registers the cohort routes; Step 2 adds the bulk cohort
 * CSV import under the same prefix (confidential classification already
 * covers it); allocation/groups (Step 3) and supervisor
 * assignment/reassignment (Steps 5–6) add theirs here. Unknown paths keep
 * the existing 404 behaviour.
 */
export function createCoordinatorRouter(
  controller: CoordinatorController,
): Router {
  const router: Router = Router();

  router.get(
    "/students",
    createQueryValidator(listCohortStudentsQuerySchema),
    controller.listStudents,
  );
  router.post(
    "/students",
    createBodyValidator(registerCohortStudentBodySchema),
    controller.registerStudent,
  );
  router.post(
    "/students/bulk-import",
    createQueryValidator(bulkImportCohortStudentsQuerySchema),
    createCsvUploadMiddleware(BULK_COHORT_IMPORT_MAX_FILE_BYTES),
    controller.bulkImportStudents,
  );
  router.patch(
    "/students/:registration_id",
    createParamsValidator(cohortStudentIdParamsSchema),
    createBodyValidator(updateCohortStudentBodySchema),
    controller.updateStudent,
  );
  router.post(
    "/students/:registration_id/remove",
    createParamsValidator(cohortStudentIdParamsSchema),
    createBodyValidator(removeCohortStudentBodySchema),
    controller.removeStudent,
  );

  return router;
}

export function createProjectsRouter(): Router {
  const router: Router = Router();
  return router;
}
