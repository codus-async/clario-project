import type {
  ExaminationPackageDto,
  ExaminerProjectListDto,
} from "@clario/shared-contracts";

import type { ListExaminerProjectsQuery } from "./examiner-material.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-50 commands (Slice 6 Step 3): tenant + examiner from the
 * session, access by ACTIVE appointment only (SEC-13). No
 * programme/session/examiner field a client could supply — the
 * list filters only narrow the examiner's own assignments.
 */
export interface ListExaminerProjectsCommand extends WorkspaceCommandBase {
  query: ListExaminerProjectsQuery;
}
export type ListExaminerProjectsResult = ExaminerProjectListDto;

export interface GetExaminationPackageCommand extends WorkspaceCommandBase {
  projectId: string;
}
export type GetExaminationPackageResult = ExaminationPackageDto;
