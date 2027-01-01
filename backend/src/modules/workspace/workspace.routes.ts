import { Router } from "express";

import {
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import { createDocumentUploadMiddleware } from "../../infrastructure/storage/document-upload.js";
import {
  listSubmissionVersionsQuerySchema,
  projectMilestoneParamsSchema,
  storageObjectIdParamsSchema,
  type WorkspaceController,
} from "./workspace.controller.js";

/**
 * Slice 5 document routes, mounted after the F-66 PEP at
 * `/api/v1/documents`. Step 0 registers only the authorised download
 * (F-77, PEP-confidential: IA/PA denied before the handler, BR-25);
 * workspace/milestone routes join the coordinator/projects
 * routers in Steps 1–8; submission routes are below (Step 3) under their Step 0 classifications.
 */
export function createDocumentsRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get(
    "/:storage_object_id/download",
    createParamsValidator(storageObjectIdParamsSchema),
    controller.downloadDocument,
  );
  return router;
}

/**
 * Formal submission routes (F-32/F-35/F-43, Step 3), mounted at
 * `/api/v1/projects` after the coordinator projects router. The
 * `/projects/{id}/milestones` prefix is PEP-confidential (Step 0), so
 * IA/PA are denied before any handler; the service re-checks
 * relationship + BR-08 on every request. No delete/overwrite route
 * exists for historical versions (AC-F35-03).
 */
export function createProjectSubmissionsRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.post(
    "/:project_id/milestones/:milestone_id/submissions",
    createParamsValidator(projectMilestoneParamsSchema),
    createDocumentUploadMiddleware(),
    controller.submitSubmission,
  );
  router.get(
    "/:project_id/milestones/:milestone_id/versions",
    createParamsValidator(projectMilestoneParamsSchema),
    createQueryValidator(listSubmissionVersionsQuerySchema),
    controller.listSubmissionVersions,
  );
  return router;
}
