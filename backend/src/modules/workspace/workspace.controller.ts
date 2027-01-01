import { RoleCode } from "@clario/shared-contracts";
import type { Request, RequestHandler } from "express";
import { z } from "zod";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { getValidatedParams } from "../../middleware/request-validation.js";
import { requireCoordinatorActor } from "../coordinator/coordinator-scope.js";
import type { DocumentService } from "./document.service.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

export const storageObjectIdParamsSchema = z
  .object({ storage_object_id: z.uuid() })
  .strict();
export type StorageObjectIdParams = z.infer<
  typeof storageObjectIdParamsSchema
>;

/**
 * Slice 5 workspace controller. Step 0 exposes only the authorised
 * document download (F-77) to prove the storage pipeline; upload
 * business endpoints land with submissions/shared docs/extensions
 * (Steps 3/5/6) on the same service. The PEP has already enforced
 * session, tenant, subscription and confidentiality (IA/PA denied,
 * BR-25); the service re-checks relationship on every request.
 */
function requireWorkspaceActor(req: Request): WorkspaceCommandBase {
  const context = req.tenantContext;
  const auth = req.authContext;
  if (context === undefined || auth === undefined || auth.institutionId === null) {
    throw new AppError(
      ERROR_CODES.UNAUTHORIZED_SESSION,
      "The request reached a workspace handler without a policy enforcement context.",
    );
  }
  return {
    institutionId: auth.institutionId,
    tenantContext: context,
    actor: {
      userId: auth.userId,
      activeRole: auth.activeRole,
      ip: req.ip ?? null,
    },
    appointmentId:
      auth.activeRole === RoleCode.PROJECT_COORDINATOR
        ? requireCoordinatorActor(req).appointmentId
        : null,
  };
}

export interface WorkspaceController {
  downloadDocument: RequestHandler;
}

export function createWorkspaceController(deps: {
  documentService: DocumentService;
}): WorkspaceController {
  const downloadDocument: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { storage_object_id } =
      getValidatedParams<StorageObjectIdParams>(req);
    const authorized = await deps.documentService.authorizeDownload({
      ...command,
      storageObjectId: storage_object_id,
    });
    const stream = await deps.documentService.openDownloadStream(
      authorized.key,
    );
    const fileName = authorized.storageObject.sanitized_file_name.replace(
      /["\r\n]/g,
      "_",
    );
    res.status(200);
    res.setHeader(
      "Content-Type",
      authorized.storageObject.validated_mime_type,
    );
    res.setHeader(
      "Content-Length",
      String(authorized.storageObject.file_size_bytes),
    );
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${fileName}"`,
    );
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    stream.pipe(res);
  };

  return { downloadDocument };
}
