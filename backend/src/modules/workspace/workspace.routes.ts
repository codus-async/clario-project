import { Router } from "express";

import { createParamsValidator } from "../../middleware/request-validation.js";
import {
  storageObjectIdParamsSchema,
  type WorkspaceController,
} from "./workspace.controller.js";

/**
 * Slice 5 document routes, mounted after the F-66 PEP at
 * `/api/v1/documents`. Step 0 registers only the authorised download
 * (F-77, PEP-confidential: IA/PA denied before the handler, BR-25);
 * workspace/milestone/submission routes join the coordinator/projects
 * routers in Steps 1–8 under their Step 0 classifications.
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
