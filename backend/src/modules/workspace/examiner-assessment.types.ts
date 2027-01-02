import type { ExaminerAssessmentDto } from "@clario/shared-contracts";

import type {
  SaveExaminerAssessmentDraftBody,
  SubmitExaminerAssessmentBody,
} from "./examiner-assessment.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-52–F-55 commands (Slice 6 Step 4): tenant + examiner from the
 * session, access by ACTIVE appointment only (SEC-13). No
 * programme/session/examiner/appointment field a client could
 * supply; the response is the examiner's OWN assessment only
 * (BR-17 blindness).
 */

export interface SaveExaminerAssessmentDraftCommand
  extends WorkspaceCommandBase {
  projectId: string;
  body: SaveExaminerAssessmentDraftBody;
}

export interface SubmitExaminerAssessmentCommand
  extends WorkspaceCommandBase {
  projectId: string;
  body: SubmitExaminerAssessmentBody;
}

export type ExaminerAssessmentResult = ExaminerAssessmentDto;
