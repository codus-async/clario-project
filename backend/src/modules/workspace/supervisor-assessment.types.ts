import type {
  SupervisorAssessmentDto,
  SupervisorAssessmentsDto,
} from "@clario/shared-contracts";

import type {
  SaveSupervisorAssessmentDraftBody,
  SubmitSupervisorAssessmentBody,
} from "./supervisor-assessment.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-56/F-39 commands (Slice 6 Step 5): tenant + supervisor from
 * the session, access by ACTIVE supervision history only
 * (SEC-12, decision 14 — a former supervisor loses access the
 * moment reassignment flips history, and the new supervisor
 * inherits the per-student sheets). No programme/session/
 * supervisor/registration field a client could supply; the
 * response carries only the supervisor's own per-student sheets
 * (BR-17 blindness — examiner scores never serialise here).
 */

export interface GetSupervisorAssessmentsCommand
  extends WorkspaceCommandBase {
  projectId: string;
}

export interface SaveSupervisorAssessmentDraftCommand
  extends WorkspaceCommandBase {
  projectId: string;
  studentUserId: string;
  body: SaveSupervisorAssessmentDraftBody;
}

export interface SubmitSupervisorAssessmentCommand
  extends WorkspaceCommandBase {
  projectId: string;
  studentUserId: string;
  body: SubmitSupervisorAssessmentBody;
}

export type SupervisorAssessmentsResult = SupervisorAssessmentsDto;
export type SupervisorAssessmentResult = SupervisorAssessmentDto;
