import { RoleCode } from "@clario/shared-contracts";
import type { Request, RequestHandler } from "express";
import { z } from "zod";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import {
  removeUploadedTempFile,
  requireUploadedFile,
} from "../../infrastructure/storage/document-upload.js";
import { requireCoordinatorActor } from "../coordinator/coordinator-scope.js";
import type { DocumentService } from "./document.service.js";
import {
  listSubmissionVersionsQuerySchema,
  projectMilestoneParamsSchema,
  submitSubmissionBodySchema,
  type ListSubmissionVersionsQuery,
  type ProjectMilestoneParams,
} from "./submission.schemas.js";
import type { SubmissionService } from "./submission.service.js";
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

export {
  listSubmissionVersionsQuerySchema,
  projectMilestoneParamsSchema,
};

export interface WorkspaceController {
  downloadDocument: RequestHandler;
  submitSubmission: RequestHandler;
  listSubmissionVersions: RequestHandler;
}

/** Mandatory idempotency token (DAT-05): either documented header name. */
function requireIdempotencyToken(req: Request): string {
  const primary = req.headers["idempotency-key"];
  const alternate = req.headers["x-idempotency-key"];
  const token = typeof primary === "string" ? primary : alternate;
  if (typeof token !== "string" || token.trim() === "") {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "An Idempotency-Key header is required for formal submissions (DAT-05).",
      [{ field: "idempotency_token", message: "Idempotency-Key is required." }],
    );
  }
  if (
    typeof primary === "string" &&
    typeof alternate === "string" &&
    primary !== alternate
  ) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "Conflicting idempotency headers were supplied.",
      [{ field: "idempotency_token", message: "Conflicting idempotency headers." }],
    );
  }
  return token;
}

export function createWorkspaceController(deps: {
  documentService: DocumentService;
  submissionService: SubmissionService;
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

  /**
   * `POST /projects/{project_id}/milestones/{milestone_id}/submissions`
   * (F-32/F-35): multipart file + optional notes/revision summary,
   * mandatory Idempotency-Key. Temp file always cleaned up.
   */
  const submitSubmission: RequestHandler = async (req, res) => {
    const file = req.file;
    try {
      const command = requireWorkspaceActor(req);
      const { project_id, milestone_id } =
        getValidatedParams<ProjectMilestoneParams>(req);
      const uploaded = requireUploadedFile(req);
      const parsedBody = submitSubmissionBodySchema.safeParse(req.body ?? {});
      if (!parsedBody.success) {
        throw new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          "One or more request fields are invalid.",
          parsedBody.error.issues.map((issue) => ({
            field: issue.path.map(String).join(".") || "body",
            message:
              issue.code === "unrecognized_keys"
                ? "Unknown field."
                : issue.message,
          })),
        );
      }
      const result = await deps.submissionService.submitSubmission({
        ...command,
        projectId: project_id,
        milestoneId: milestone_id,
        filePath: uploaded.path,
        originalName: uploaded.originalname,
        idempotencyToken: requireIdempotencyToken(req),
        body: parsedBody.data,
      });
      res.status(result.idempotent_replay ? 200 : 201).json(result);
    } finally {
      await removeUploadedTempFile(file);
    }
  };

  /** `GET .../milestones/{milestone_id}/versions` (F-35 history). */
  const listSubmissionVersions: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id, milestone_id } =
      getValidatedParams<ProjectMilestoneParams>(req);
    const query = getValidatedQuery<ListSubmissionVersionsQuery>(req);
    res.status(200).json(
      await deps.submissionService.listSubmissionVersions({
        ...command,
        projectId: project_id,
        milestoneId: milestone_id,
        query,
      }),
    );
  };

  return { downloadDocument, submitSubmission, listSubmissionVersions };
}
