import { RoleCode } from "@clario/shared-contracts";
import type { Request, RequestHandler } from "express";
import { z } from "zod";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import type { ReviewService } from "./review.service.js";
import {
  listDiscussionsQuerySchema,
  postDiscussionBodySchema,
  projectSubmissionParamsSchema,
  reviewSubmissionBodySchema,
  type ListDiscussionsQuery,
  type ProjectSubmissionParams,
} from "./review.schemas.js";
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
import type { SharedDocumentService } from "./shared-document.service.js";
import type { ExtensionService } from "./extension.service.js";
import type { AssessmentStructureService } from "./assessment-structure.service.js";
import type { ExaminerMaterialService } from "./examiner-material.service.js";
import type { ExaminerAssessmentService } from "./examiner-assessment.service.js";
import type { SupervisorAssessmentService } from "./supervisor-assessment.service.js";
import type { StudentResultService } from "./student-result.service.js";
import {
  studentProjectParamsSchema,
  type StudentProjectParams,
} from "./student-result.schemas.js";
import {
  saveSupervisorAssessmentDraftBodySchema,
  submitSupervisorAssessmentBodySchema,
  supervisorProjectParamsSchema,
  supervisorStudentAssessmentParamsSchema,
  type SupervisorProjectParams,
  type SupervisorStudentAssessmentParams,
} from "./supervisor-assessment.schemas.js";
import {
  saveExaminerAssessmentDraftBodySchema,
  submitExaminerAssessmentBodySchema,
} from "./examiner-assessment.schemas.js";
import {
  examinerProjectParamsSchema,
  listExaminerProjectsQuerySchema,
  type ExaminerProjectParams,
  type ListExaminerProjectsQuery,
} from "./examiner-material.schemas.js";
import { updateAssessmentStructureBodySchema } from "./assessment-structure.schemas.js";
import type { LatePenaltyService } from "./late-penalty.service.js";
import {
  coordinatorLatePenaltyParamsSchema,
  overrideLatePenaltyBodySchema,
  updateLatePenaltyPolicyBodySchema,
  type CoordinatorLatePenaltyParams,
} from "./late-penalty.schemas.js";
import {
  coordinatorDecisionBodySchema,
  coordinatorExtensionParamsSchema,
  createExtensionBodySchema,
  listCoordinatorExtensionsQuerySchema,
  listExtensionsQuerySchema,
  projectExtensionParamsSchema,
  projectParamsSchema,
  supervisorRecommendationBodySchema,
  type CoordinatorExtensionParams,
  type ListCoordinatorExtensionsQuery,
  type ListExtensionsQuery,
  type ProjectExtensionParams,
  type ProjectParams,
} from "./extension.schemas.js";
import {
  createSharedDocumentBodySchema,
  groupDocumentParamsSchema,
  groupParamsSchema,
  listSharedDocumentsQuerySchema,
  patchSharedDocumentBodySchema,
  promoteSharedDocumentBodySchema,
  reviseSharedDocumentBodySchema,
  type GroupDocumentParams,
  type GroupParams,
  type ListSharedDocumentsQuery,
} from "./shared-document.schemas.js";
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
  supervisorProjectParamsSchema,
  supervisorStudentAssessmentParamsSchema,
  studentProjectParamsSchema,
  examinerProjectParamsSchema,
  listExaminerProjectsQuerySchema,
  coordinatorExtensionParamsSchema,
  coordinatorLatePenaltyParamsSchema,
  groupDocumentParamsSchema,
  listCoordinatorExtensionsQuerySchema,
  listExtensionsQuerySchema,
  projectExtensionParamsSchema,
  projectParamsSchema,
  groupParamsSchema,
  listSharedDocumentsQuerySchema,
  listDiscussionsQuerySchema,
  listSubmissionVersionsQuerySchema,
  projectMilestoneParamsSchema,
  projectSubmissionParamsSchema,
};

export interface WorkspaceController {
  downloadDocument: RequestHandler;
  submitSubmission: RequestHandler;
  listSubmissionVersions: RequestHandler;
  reviewSubmission: RequestHandler;
  listDiscussions: RequestHandler;
  postDiscussion: RequestHandler;
  listSharedDocuments: RequestHandler;
  createSharedDocument: RequestHandler;
  getSharedDocument: RequestHandler;
  reviseSharedDocument: RequestHandler;
  patchSharedDocument: RequestHandler;
  archiveSharedDocument: RequestHandler;
  promoteSharedDocument: RequestHandler;
  createExtension: RequestHandler;
  listExtensions: RequestHandler;
  getExtension: RequestHandler;
  supervisorRecommendation: RequestHandler;
  listCoordinatorExtensions: RequestHandler;
  coordinatorExtensionDecision: RequestHandler;
  getAssessmentStructure: RequestHandler;
  updateAssessmentStructure: RequestHandler;
  getLatePenaltyPolicy: RequestHandler;
  updateLatePenaltyPolicy: RequestHandler;
  overrideLatePenalty: RequestHandler;
  listExaminerProjects: RequestHandler;
  getExaminationPackage: RequestHandler;
  saveExaminerAssessmentDraft: RequestHandler;
  submitExaminerAssessment: RequestHandler;
  getSupervisorAssessments: RequestHandler;
  saveSupervisorAssessmentDraft: RequestHandler;
  submitSupervisorAssessment: RequestHandler;
  getStudentResultBreakdown: RequestHandler;
  getStudentCompletionStatus: RequestHandler;
}

/** Mandatory idempotency token (DAT-05): either documented header name. */
function requireIdempotencyToken(req: Request): string {
  const primary = req.headers["idempotency-key"];
  const alternate = req.headers["x-idempotency-key"];
  const token = typeof primary === "string" ? primary : alternate;
  if (typeof token !== "string" || token.trim() === "") {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "An Idempotency-Key header is required for this upload (DAT-05).",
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

function parseBody<T>(
  schema: {
    safeParse: (input: unknown) =>
      | { success: true; data: T }
      | {
          success: false;
          error: {
            issues: readonly {
              code: string;
              path: readonly PropertyKey[];
              message: string;
            }[];
          };
        };
  },
  rawBody: unknown,
): T {
  const parsed = schema.safeParse(rawBody ?? {});
  if (!parsed.success) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "One or more request fields are invalid.",
      parsed.error.issues.map((issue) => ({
        field: issue.path.map(String).join(".") || "body",
        message:
          issue.code === "unrecognized_keys"
            ? "Unknown field."
            : issue.message,
      })),
    );
  }
  return parsed.data;
}

export function createWorkspaceController(deps: {
  documentService: DocumentService;
  submissionService: SubmissionService;
  reviewService: ReviewService;
  sharedDocumentService: SharedDocumentService;
  extensionService: ExtensionService;
  latePenaltyService: LatePenaltyService;
  assessmentStructureService: AssessmentStructureService;
  examinerMaterialService: ExaminerMaterialService;
  examinerAssessmentService: ExaminerAssessmentService;
  supervisorAssessmentService: SupervisorAssessmentService;
  studentResultService: StudentResultService;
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

  /** Optional annotated attachment (FR-111): file ⇒ Idempotency-Key. */
  const optionalAttachment = (req: Request) => {
    if (req.file === undefined) return undefined;
    return {
      filePath: (req.file as Express.Multer.File & { path: string }).path,
      originalName: req.file.originalname,
      idempotencyToken: requireIdempotencyToken(req),
    };
  };

  /**
   * `POST /projects/{project_id}/submissions/{version_id}/review`
   * (F-33): assigned supervisor only; JSON, or multipart with an
   * optional annotated feedback attachment.
   */
  const reviewSubmission: RequestHandler = async (req, res) => {
    const file = req.file;
    try {
      const command = requireWorkspaceActor(req);
      const { project_id, version_id } =
        getValidatedParams<ProjectSubmissionParams>(req);
      const attachment = optionalAttachment(req);
      const result = await deps.reviewService.reviewSubmission({
        ...command,
        projectId: project_id,
        versionId: version_id,
        body: parseBody(reviewSubmissionBodySchema, req.body),
        ...(attachment !== undefined ? { attachment } : {}),
      });
      res.status(200).json(result);
    } finally {
      await removeUploadedTempFile(file);
    }
  };

  /** `GET .../submissions/{version_id}/discussions` (F-34 thread). */
  const listDiscussions: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id, version_id } =
      getValidatedParams<ProjectSubmissionParams>(req);
    const query = getValidatedQuery<ListDiscussionsQuery>(req);
    res.status(200).json(
      await deps.reviewService.listDiscussions({
        ...command,
        projectId: project_id,
        versionId: version_id,
        query,
      }),
    );
  };

  /**
   * `POST .../submissions/{version_id}/discussions` (F-34): any group
   * member or the assigned supervisor; formal feedback + attachment
   * are supervisor-only (service-enforced).
   */
  const postDiscussion: RequestHandler = async (req, res) => {
    const file = req.file;
    try {
      const command = requireWorkspaceActor(req);
      const { project_id, version_id } =
        getValidatedParams<ProjectSubmissionParams>(req);
      const attachment = optionalAttachment(req);
      const result = await deps.reviewService.postDiscussion({
        ...command,
        projectId: project_id,
        versionId: version_id,
        body: parseBody(postDiscussionBodySchema, req.body),
        ...(attachment !== undefined ? { attachment } : {}),
      });
      res.status(201).json(result);
    } finally {
      await removeUploadedTempFile(file);
    }
  };

  /** `GET /groups/{group_id}/shared-documents` (F-37 list). */
  const listSharedDocuments: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { group_id } = getValidatedParams<GroupParams>(req);
    const query = getValidatedQuery<ListSharedDocumentsQuery>(req);
    res.status(200).json(
      await deps.sharedDocumentService.listSharedDocuments({
        ...command,
        groupId: group_id,
        query,
      }),
    );
  };

  /** `POST /groups/{group_id}/shared-documents` (any member, FR-122). */
  const createSharedDocument: RequestHandler = async (req, res) => {
    const file = req.file;
    try {
      const command = requireWorkspaceActor(req);
      const { group_id } = getValidatedParams<GroupParams>(req);
      const uploaded = requireUploadedFile(req);
      const result = await deps.sharedDocumentService.createSharedDocument({
        ...command,
        groupId: group_id,
        filePath: uploaded.path,
        originalName: uploaded.originalname,
        idempotencyToken: requireIdempotencyToken(req),
        body: parseBody(createSharedDocumentBodySchema, req.body),
      });
      res.status(result.idempotent_replay ? 200 : 201).json(result);
    } finally {
      await removeUploadedTempFile(file);
    }
  };

  const getSharedDocument: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { group_id, document_id } =
      getValidatedParams<GroupDocumentParams>(req);
    res.status(200).json(
      await deps.sharedDocumentService.getSharedDocument({
        ...command,
        groupId: group_id,
        documentId: document_id,
      }),
    );
  };

  const reviseSharedDocument: RequestHandler = async (req, res) => {
    const file = req.file;
    try {
      const command = requireWorkspaceActor(req);
      const { group_id, document_id } =
        getValidatedParams<GroupDocumentParams>(req);
      const uploaded = requireUploadedFile(req);
      const result = await deps.sharedDocumentService.reviseSharedDocument({
        ...command,
        groupId: group_id,
        documentId: document_id,
        filePath: uploaded.path,
        originalName: uploaded.originalname,
        idempotencyToken: requireIdempotencyToken(req),
        body: parseBody(reviseSharedDocumentBodySchema, req.body),
      });
      res.status(result.idempotent_replay ? 200 : 201).json(result);
    } finally {
      await removeUploadedTempFile(file);
    }
  };

  const patchSharedDocument: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { group_id, document_id } =
      getValidatedParams<GroupDocumentParams>(req);
    res.status(200).json(
      await deps.sharedDocumentService.patchSharedDocument({
        ...command,
        groupId: group_id,
        documentId: document_id,
        body: parseBody(patchSharedDocumentBodySchema, req.body),
      }),
    );
  };

  const archiveSharedDocument: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { group_id, document_id } =
      getValidatedParams<GroupDocumentParams>(req);
    res.status(200).json(
      await deps.sharedDocumentService.archiveSharedDocument({
        ...command,
        groupId: group_id,
        documentId: document_id,
      }),
    );
  };

  /** Promote to formal submission (FR-126, designated submitter). */
  const promoteSharedDocument: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { group_id, document_id } =
      getValidatedParams<GroupDocumentParams>(req);
    const result = await deps.sharedDocumentService.promoteSharedDocument({
      ...command,
      groupId: group_id,
      documentId: document_id,
      idempotencyToken: requireIdempotencyToken(req),
      body: parseBody(promoteSharedDocumentBodySchema, req.body),
    });
    res.status(result.idempotent_replay ? 200 : 201).json(result);
  };

  /** `POST /projects/{project_id}/extensions` (FR-140, any member). */
  const createExtension: RequestHandler = async (req, res) => {
    const file = req.file;
    try {
      const command = requireWorkspaceActor(req);
      const { project_id } = getValidatedParams<ProjectParams>(req);
      const evidence = optionalAttachment(req);
      const result = await deps.extensionService.createExtension({
        ...command,
        projectId: project_id,
        body: parseBody(createExtensionBodySchema, req.body),
        ...(evidence !== undefined ? { evidence } : {}),
      });
      res.status(result.idempotent_replay ? 200 : 201).json(result);
    } finally {
      await removeUploadedTempFile(file);
    }
  };

  const listExtensions: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } = getValidatedParams<ProjectParams>(req);
    const query = getValidatedQuery<ListExtensionsQuery>(req);
    res.status(200).json(
      await deps.extensionService.listExtensions({
        ...command,
        projectId: project_id,
        query,
      }),
    );
  };

  const getExtension: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id, extension_id } =
      getValidatedParams<ProjectExtensionParams>(req);
    res.status(200).json(
      await deps.extensionService.getExtension({
        ...command,
        projectId: project_id,
        extensionId: extension_id,
      }),
    );
  };

  /** Supervisor recommend/decline (FR-142, assigned supervisor only). */
  const supervisorRecommendation: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id, extension_id } =
      getValidatedParams<ProjectExtensionParams>(req);
    res.status(200).json(
      await deps.extensionService.supervisorRecommendation({
        ...command,
        projectId: project_id,
        extensionId: extension_id,
        body: parseBody(supervisorRecommendationBodySchema, req.body),
      }),
    );
  };

  /** Coordinator pending queue (BR-03 scope, metadata-only). */
  const listCoordinatorExtensions: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const query =
      getValidatedQuery<ListCoordinatorExtensionsQuery>(req);
    res.status(200).json(
      await deps.extensionService.listCoordinatorExtensions({
        ...command,
        query,
      }),
    );
  };

  /** Coordinator approve/reject (FR-143, BR-15). */
  const coordinatorExtensionDecision: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { extension_id } =
      getValidatedParams<CoordinatorExtensionParams>(req);
    res.status(200).json(
      await deps.extensionService.coordinatorDecision({
        ...command,
        extensionId: extension_id,
        body: parseBody(coordinatorDecisionBodySchema, req.body),
      }),
    );
  };

  /** `GET /coordinator/assessment-structure` (FR-172, scope-bound). */
  const getAssessmentStructure: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    res
      .status(200)
      .json(await deps.assessmentStructureService.getStructure(command));
  };

  /** `PUT /coordinator/assessment-structure` (FR-172 full replacement). */
  const updateAssessmentStructure: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    res.status(200).json(
      await deps.assessmentStructureService.updateStructure({
        ...command,
        body: parseBody(updateAssessmentStructureBodySchema, req.body),
      }),
    );
  };

  /** `GET /coordinator/late-penalty-policy` (FR-148, scope-bound). */
  const getLatePenaltyPolicy: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    res.status(200).json(await deps.latePenaltyService.getPolicy(command));
  };

  /** `PUT /coordinator/late-penalty-policy` (FR-148 full replacement). */
  const updateLatePenaltyPolicy: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    res.status(200).json(
      await deps.latePenaltyService.updatePolicy({
        ...command,
        body: parseBody(updateLatePenaltyPolicyBodySchema, req.body),
      }),
    );
  };

  /** `POST /coordinator/late-penalties/{penalty_id}/override` (FR-150). */
  const overrideLatePenalty: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { penalty_id } =
      getValidatedParams<CoordinatorLatePenaltyParams>(req);
    res.status(200).json(
      await deps.latePenaltyService.overridePenalty({
        ...command,
        penaltyId: penalty_id,
        body: parseBody(overrideLatePenaltyBodySchema, req.body),
      }),
    );
  };

  /** `GET /examiner/projects` (FR-169, ACTIVE appointments only). */
  const listExaminerProjects: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    res.status(200).json(
      await deps.examinerMaterialService.listProjects({
        ...command,
        query: getValidatedQuery<ListExaminerProjectsQuery>(req),
      }),
    );
  };

  /** `GET /examiner/projects/{project_id}/package` (FR-170/FR-171). */
  const getExaminationPackage: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } = getValidatedParams<ExaminerProjectParams>(req);
    res.status(200).json(
      await deps.examinerMaterialService.getPackage({
        ...command,
        projectId: project_id,
      }),
    );
  };

  /** `PUT /examiner/projects/{id}/assessment/draft` (FR-185). */
  const saveExaminerAssessmentDraft: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } = getValidatedParams<ExaminerProjectParams>(req);
    res.status(200).json(
      await deps.examinerAssessmentService.saveDraft({
        ...command,
        projectId: project_id,
        body: parseBody(saveExaminerAssessmentDraftBodySchema, req.body),
      }),
    );
  };

  /** `POST /examiner/projects/{id}/assessment/submit` (FR-187–FR-191). */
  const submitExaminerAssessment: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } = getValidatedParams<ExaminerProjectParams>(req);
    res.status(200).json(
      await deps.examinerAssessmentService.submit({
        ...command,
        projectId: project_id,
        body: parseBody(submitExaminerAssessmentBodySchema, req.body),
      }),
    );
  };

  /** `GET /supervisor/projects/{id}/assessments` (FR-129/FR-194). */
  const getSupervisorAssessments: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } =
      getValidatedParams<SupervisorProjectParams>(req);
    res.status(200).json(
      await deps.supervisorAssessmentService.getAssessments({
        ...command,
        projectId: project_id,
      }),
    );
  };

  /**
   * `PUT /supervisor/projects/{id}/students/{student_user_id}/
   * assessment/draft` (FR-193/FR-194).
   */
  const saveSupervisorAssessmentDraft: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id, student_user_id } =
      getValidatedParams<SupervisorStudentAssessmentParams>(req);
    res.status(200).json(
      await deps.supervisorAssessmentService.saveDraft({
        ...command,
        projectId: project_id,
        studentUserId: student_user_id,
        body: parseBody(saveSupervisorAssessmentDraftBodySchema, req.body),
      }),
    );
  };

  /**
   * `POST /supervisor/projects/{id}/students/{student_user_id}/
   * assessment/submit` (FR-196/FR-197).
   */
  const submitSupervisorAssessment: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id, student_user_id } =
      getValidatedParams<SupervisorStudentAssessmentParams>(req);
    res.status(200).json(
      await deps.supervisorAssessmentService.submit({
        ...command,
        projectId: project_id,
        studentUserId: student_user_id,
        body: parseBody(submitSupervisorAssessmentBodySchema, req.body),
      }),
    );
  };

  /** `GET /student/projects/{id}/result-breakdown` (F-61, FR-213). */
  const getStudentResultBreakdown: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } =
      getValidatedParams<StudentProjectParams>(req);
    res.status(200).json(
      await deps.studentResultService.resultBreakdown({
        ...command,
        projectId: project_id,
      }),
    );
  };

  /** `GET /student/projects/{id}/completion-status` (F-62, FR-216). */
  const getStudentCompletionStatus: RequestHandler = async (req, res) => {
    const command = requireWorkspaceActor(req);
    const { project_id } =
      getValidatedParams<StudentProjectParams>(req);
    res.status(200).json(
      await deps.studentResultService.completionStatus({
        ...command,
        projectId: project_id,
      }),
    );
  };

  return {
    downloadDocument,
    submitSubmission,
    listSubmissionVersions,
    reviewSubmission,
    listDiscussions,
    postDiscussion,
    listSharedDocuments,
    createSharedDocument,
    getSharedDocument,
    reviseSharedDocument,
    patchSharedDocument,
    archiveSharedDocument,
    promoteSharedDocument,
    createExtension,
    listExtensions,
    getExtension,
    supervisorRecommendation,
    listCoordinatorExtensions,
    coordinatorExtensionDecision,
    getAssessmentStructure,
    updateAssessmentStructure,
    getLatePenaltyPolicy,
    updateLatePenaltyPolicy,
    overrideLatePenalty,
    listExaminerProjects,
    getExaminationPackage,
    saveExaminerAssessmentDraft,
    submitExaminerAssessment,
    getSupervisorAssessments,
    saveSupervisorAssessmentDraft,
    submitSupervisorAssessment,
    getStudentResultBreakdown,
    getStudentCompletionStatus,
  };
}
