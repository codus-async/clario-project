import { Router } from "express";

import {
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import { createDocumentUploadMiddleware } from "../../infrastructure/storage/document-upload.js";
import {
  examinerProjectParamsSchema,
  supervisorProjectParamsSchema,
  supervisorStudentAssessmentParamsSchema,
  studentProjectParamsSchema,
  listExaminerProjectsQuerySchema,
  coordinatorExtensionParamsSchema,
  coordinatorLatePenaltyParamsSchema,
  groupDocumentParamsSchema,
  groupParamsSchema,
  listCoordinatorExtensionsQuerySchema,
  listExtensionsQuerySchema,
  listSharedDocumentsQuerySchema,
  listDiscussionsQuerySchema,
  listSubmissionVersionsQuerySchema,
  projectExtensionParamsSchema,
  projectMilestoneParamsSchema,
  projectParamsSchema,
  projectSubmissionParamsSchema,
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
  // Step 4 review/discussions (F-33/F-34): the submissions prefix is
  // PEP-confidential (Step 0), so IA/PA are denied before any handler;
  // coordinator discussion denial is service-enforced (FR-114). No
  // edit/delete route exists (decision 12, append-only).
  router.post(
    "/:project_id/submissions/:version_id/review",
    createParamsValidator(projectSubmissionParamsSchema),
    createDocumentUploadMiddleware({ optionalFile: true }),
    controller.reviewSubmission,
  );
  router.get(
    "/:project_id/submissions/:version_id/discussions",
    createParamsValidator(projectSubmissionParamsSchema),
    createQueryValidator(listDiscussionsQuerySchema),
    controller.listDiscussions,
  );
  router.post(
    "/:project_id/submissions/:version_id/discussions",
    createParamsValidator(projectSubmissionParamsSchema),
    createDocumentUploadMiddleware({ optionalFile: true }),
    controller.postDiscussion,
  );
  return router;
}

/**
 * Shared group document routes (F-37, Step 5), mounted at
 * `/api/v1/groups`. The prefix is PEP-confidential (Step 0), so IA/PA
 * are denied before any handler; the service re-checks group
 * membership / supervisor relationship / coordinator metadata-only on
 * every request. Downloads reuse the Step 0 document route. No hard
 * delete route exists (decision 13).
 */
export function createGroupSharedDocumentsRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get(
    "/:group_id/shared-documents",
    createParamsValidator(groupParamsSchema),
    createQueryValidator(listSharedDocumentsQuerySchema),
    controller.listSharedDocuments,
  );
  router.post(
    "/:group_id/shared-documents",
    createParamsValidator(groupParamsSchema),
    createDocumentUploadMiddleware(),
    controller.createSharedDocument,
  );
  router.get(
    "/:group_id/shared-documents/:document_id",
    createParamsValidator(groupDocumentParamsSchema),
    controller.getSharedDocument,
  );
  router.post(
    "/:group_id/shared-documents/:document_id/revisions",
    createParamsValidator(groupDocumentParamsSchema),
    createDocumentUploadMiddleware(),
    controller.reviseSharedDocument,
  );
  router.patch(
    "/:group_id/shared-documents/:document_id",
    createParamsValidator(groupDocumentParamsSchema),
    controller.patchSharedDocument,
  );
  router.post(
    "/:group_id/shared-documents/:document_id/archive",
    createParamsValidator(groupDocumentParamsSchema),
    controller.archiveSharedDocument,
  );
  router.post(
    "/:group_id/shared-documents/:document_id/promote",
    createParamsValidator(groupDocumentParamsSchema),
    controller.promoteSharedDocument,
  );
  return router;
}

/**
 * Deadline extension routes (F-42, Step 6), mounted at
 * `/api/v1/projects`. The `/projects/{id}/extensions` prefix is
 * PEP-confidential (Step 0), so IA/PA are denied before any handler;
 * the service re-checks relationship on every request.
 */
export function createProjectExtensionsRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.post(
    "/:project_id/extensions",
    createParamsValidator(projectParamsSchema),
    createDocumentUploadMiddleware({ optionalFile: true }),
    controller.createExtension,
  );
  router.get(
    "/:project_id/extensions",
    createParamsValidator(projectParamsSchema),
    createQueryValidator(listExtensionsQuerySchema),
    controller.listExtensions,
  );
  router.get(
    "/:project_id/extensions/:extension_id",
    createParamsValidator(projectExtensionParamsSchema),
    controller.getExtension,
  );
  router.post(
    "/:project_id/extensions/:extension_id/supervisor-recommendation",
    createParamsValidator(projectExtensionParamsSchema),
    controller.supervisorRecommendation,
  );
  return router;
}

/**
 * Coordinator extension queue + decision (F-42, Step 6), mounted at
 * `/api/v1/coordinator`. PEP-confidential prefix (Step 0); scope
 * comes from the bound appointment only (BR-03), payloads are
 * metadata-only with the evidence-download exception (decision 6).
 */
export function createCoordinatorExtensionsRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get(
    "/extensions",
    createQueryValidator(listCoordinatorExtensionsQuerySchema),
    controller.listCoordinatorExtensions,
  );
  router.post(
    "/extensions/:extension_id/decision",
    createParamsValidator(coordinatorExtensionParamsSchema),
    controller.coordinatorExtensionDecision,
  );
  return router;
}

/**
 * Coordinator late-penalty policy + override (F-44, Step 7), mounted
 * at `/api/v1/coordinator`. PEP-confidential prefixes (Step 0:
 * `/coordinator/late-penalty-policy`, `/coordinator/late-penalties`);
 * scope comes from the bound appointment only (BR-03).
 */
export function createCoordinatorLatePenaltiesRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get("/late-penalty-policy", controller.getLatePenaltyPolicy);
  router.put("/late-penalty-policy", controller.updateLatePenaltyPolicy);
  router.post(
    "/late-penalties/:penalty_id/override",
    createParamsValidator(coordinatorLatePenaltyParamsSchema),
    controller.overrideLatePenalty,
  );
  return router;
}

/**
 * Coordinator assessment structure (F-51, Slice 6 Step 0), mounted
 * at `/api/v1/coordinator`. PEP-confidential prefix; scope comes
 * from the bound appointment only (BR-03).
 */
export function createCoordinatorAssessmentStructureRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get("/assessment-structure", controller.getAssessmentStructure);
  router.put("/assessment-structure", controller.updateAssessmentStructure);
  return router;
}

/**
 * Examiner material access routes (F-50, Slice 6 Step 3), mounted
 * at `/api/v1/examiner`. The prefix is PEP-confidential (classified
 * Slice 4 Step 0), so IA/PA are denied before any handler; the
 * service re-checks the ACTIVE appointment on every request
 * (SEC-13) and the package serializer is blindness-pinned (BR-17).
 * Step 4 adds the examiner's own assessment draft/submit
 * (F-52–F-55) on the same prefix; no other mutation exists.
 */
export function createExaminerMaterialRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get(
    "/projects",
    createQueryValidator(listExaminerProjectsQuerySchema),
    controller.listExaminerProjects,
  );
  router.get(
    "/projects/:project_id/package",
    createParamsValidator(examinerProjectParamsSchema),
    controller.getExaminationPackage,
  );
  router.put(
    "/projects/:project_id/assessment/draft",
    createParamsValidator(examinerProjectParamsSchema),
    controller.saveExaminerAssessmentDraft,
  );
  router.post(
    "/projects/:project_id/assessment/submit",
    createParamsValidator(examinerProjectParamsSchema),
    controller.submitExaminerAssessment,
  );
  return router;
}

/**
 * Supervisor performance assessment routes (F-56/F-39, Slice 6
 * Step 5), mounted at `/api/v1/supervisor` alongside the dashboard
 * router. The prefix is PEP-confidential (classified Slice 4
 * Step 0), so IA/PA are denied before any handler; the service
 * re-checks the ACTIVE supervision history on every request
 * (SEC-12, decision 14) and the serializers are blindness-pinned
 * (BR-17). Per-student sheets only (F-39); no other mutation
 * exists.
 */
export function createSupervisorAssessmentRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get(
    "/projects/:project_id/assessments",
    createParamsValidator(supervisorProjectParamsSchema),
    controller.getSupervisorAssessments,
  );
  router.put(
    "/projects/:project_id/students/:student_user_id/assessment/draft",
    createParamsValidator(supervisorStudentAssessmentParamsSchema),
    controller.saveSupervisorAssessmentDraft,
  );
  router.post(
    "/projects/:project_id/students/:student_user_id/assessment/submit",
    createParamsValidator(supervisorStudentAssessmentParamsSchema),
    controller.submitSupervisorAssessment,
  );
  return router;
}

/**
 * Student published result routes (F-61/F-62, Slice 6 Step 7),
 * mounted at `/api/v1/student`. The prefix is PEP-confidential
 * (classified Slice 4 Step 0), so IA/PA are denied before any
 * handler; the service re-checks own-project relationship on
 * every request (SEC-11/FR-121).
 */
export function createStudentResultRouter(
  controller: WorkspaceController,
): Router {
  const router: Router = Router();
  router.get(
    "/projects/:project_id/result-breakdown",
    createParamsValidator(studentProjectParamsSchema),
    controller.getStudentResultBreakdown,
  );
  router.get(
    "/projects/:project_id/completion-status",
    createParamsValidator(studentProjectParamsSchema),
    controller.getStudentCompletionStatus,
  );
  return router;
}
