import { env } from "../../config/env.js";
import { appendAuditRecord } from "../../infrastructure/audit/audit-writer.js";
import { prisma } from "../../infrastructure/database/prisma.js";
import {
  withInstitutionScopeTransaction,
  withTenantTransaction,
} from "../../infrastructure/database/tenant-transaction.js";
import { LocalFsStorageAdapter } from "../../infrastructure/storage/local-fs-storage.js";
import {
  BypassMalwareScanner,
  ClamdMalwareScanner,
  type MalwareScanner,
} from "../../infrastructure/storage/malware-scanner.js";
import { S3StorageAdapter } from "../../infrastructure/storage/s3-storage.js";
import type { ObjectStorageAdapter } from "../../infrastructure/storage/storage.types.js";
import { DeadlineSchedulerService } from "./deadline-scheduler.service.js";
import {
  DocumentService,
  type WorkspaceDependencies,
} from "./document.service.js";
import { ExtensionService } from "./extension.service.js";
import { AssessmentStructureService } from "./assessment-structure.service.js";
import { ExaminerMaterialService } from "./examiner-material.service.js";
import { ExaminerAssessmentService } from "./examiner-assessment.service.js";
import { SupervisorAssessmentService } from "./supervisor-assessment.service.js";
import { StudentResultService } from "./student-result.service.js";
import { LatePenaltyService } from "./late-penalty.service.js";
import { ReviewService } from "./review.service.js";
import { SharedDocumentService } from "./shared-document.service.js";
import { SubmissionService } from "./submission.service.js";
import { createWorkspaceController } from "./workspace.controller.js";
import {
  createCoordinatorAssessmentStructureRouter,
  createCoordinatorExtensionsRouter,
  createCoordinatorLatePenaltiesRouter,
  createDocumentsRouter,
  createExaminerMaterialRouter,
  createGroupSharedDocumentsRouter,
  createProjectExtensionsRouter,
  createProjectSubmissionsRouter,
  createStudentResultRouter,
  createSupervisorAssessmentRouter,
} from "./workspace.routes.js";

/**
 * Composition root for the Slice 5 workspace module. Storage driver
 * and malware scanner are selected from validated env config:
 * production config already refuses the local driver and the scan
 * bypass, so this wiring can never silently downgrade (decision 3).
 */
export function createStorageAdapter(): ObjectStorageAdapter {
  if (env.STORAGE_DRIVER === "s3") {
    return new S3StorageAdapter({
      bucket: env.STORAGE_BUCKET,
      region: env.STORAGE_S3_REGION,
      // Env superRefine guarantees both when the s3 driver is selected.
      accessKeyId: env.STORAGE_S3_ACCESS_KEY_ID ?? "",
      secretAccessKey: env.STORAGE_S3_SECRET_ACCESS_KEY ?? "",
      ...(env.STORAGE_S3_SESSION_TOKEN !== undefined
        ? { sessionToken: env.STORAGE_S3_SESSION_TOKEN }
        : {}),
      ...(env.STORAGE_S3_ENDPOINT !== undefined
        ? { endpoint: env.STORAGE_S3_ENDPOINT }
        : {}),
      encryptionKeyRef: env.STORAGE_ENCRYPTION_KEY_REF,
    });
  }
  return new LocalFsStorageAdapter({
    root: env.STORAGE_LOCAL_ROOT,
    bucket: env.STORAGE_BUCKET,
    encryptionKeyRef: env.STORAGE_ENCRYPTION_KEY_REF,
  });
}

export function createMalwareScanner(): MalwareScanner {
  if (env.MALWARE_SCAN_MODE === "clamd") {
    return new ClamdMalwareScanner({
      host: env.CLAMD_HOST,
      port: env.CLAMD_PORT,
      timeoutMs: env.CLAMD_TIMEOUT_MS,
    });
  }
  return new BypassMalwareScanner();
}

export function createWorkspaceDependencies(
  overrides: Partial<WorkspaceDependencies> = {},
): WorkspaceDependencies {
  const defaults: WorkspaceDependencies = {
    runInTenantTransaction: withTenantTransaction,
    auditWriter: { appendAuditRecord },
    storage: createStorageAdapter(),
    malwareScanner: createMalwareScanner(),
  };
  return { ...defaults, ...overrides };
}

export const workspaceDependencies: WorkspaceDependencies =
  createWorkspaceDependencies();

export const documentService = new DocumentService({
  dependencies: workspaceDependencies,
});

export const submissionService = new SubmissionService({
  dependencies: workspaceDependencies,
  documentService,
});

export const reviewService = new ReviewService({
  dependencies: workspaceDependencies,
  documentService,
});

export const sharedDocumentService = new SharedDocumentService({
  dependencies: workspaceDependencies,
  documentService,
  submissionService,
});

export const extensionService = new ExtensionService({
  dependencies: workspaceDependencies,
  documentService,
});

export const latePenaltyService = new LatePenaltyService({
  dependencies: workspaceDependencies,
});

export const assessmentStructureService = new AssessmentStructureService({
  dependencies: workspaceDependencies,
});

export const examinerMaterialService = new ExaminerMaterialService({
  dependencies: workspaceDependencies,
  assessmentStructureService,
});

export const examinerAssessmentService = new ExaminerAssessmentService({
  dependencies: workspaceDependencies,
  assessmentStructureService,
});

export const supervisorAssessmentService = new SupervisorAssessmentService({
  dependencies: workspaceDependencies,
  assessmentStructureService,
});

export const studentResultService = new StudentResultService({
  dependencies: workspaceDependencies,
  assessmentStructureService,
});

/** F-79/F-80 sweep, run by the worker process (Step 8). */
export const deadlineSchedulerService = new DeadlineSchedulerService({
  listInstitutions: () =>
    prisma.institutions.findMany({
      select: { id: true, name: true, timezone_iana: true },
      orderBy: [{ created_at: "asc" }, { id: "asc" }],
    }),
  runInInstitutionScopeTransaction: withInstitutionScopeTransaction,
  auditWriter: { appendAuditRecord },
});

const workspaceController = createWorkspaceController({
  documentService,
  submissionService,
  reviewService,
  sharedDocumentService,
  extensionService,
  latePenaltyService,
  assessmentStructureService,
  examinerMaterialService,
  examinerAssessmentService,
  supervisorAssessmentService,
  studentResultService,
});

export const documentsRouter = createDocumentsRouter(workspaceController);
export const projectSubmissionsRouter =
  createProjectSubmissionsRouter(workspaceController);
export const groupSharedDocumentsRouter =
  createGroupSharedDocumentsRouter(workspaceController);
export const projectExtensionsRouter =
  createProjectExtensionsRouter(workspaceController);
export const coordinatorExtensionsRouter =
  createCoordinatorExtensionsRouter(workspaceController);
export const coordinatorLatePenaltiesRouter =
  createCoordinatorLatePenaltiesRouter(workspaceController);

export const coordinatorAssessmentStructureRouter =
  createCoordinatorAssessmentStructureRouter(workspaceController);

export const examinerMaterialRouter =
  createExaminerMaterialRouter(workspaceController);

export const supervisorAssessmentRouter =
  createSupervisorAssessmentRouter(workspaceController);
export const studentResultRouter =
  createStudentResultRouter(workspaceController);
