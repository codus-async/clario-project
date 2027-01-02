import type {
  AcademicSessionStatus,
  ConsolidationMethod,
  RoundingMode,
} from "@clario/shared-contracts";

import type {
  AssessmentCriterionBody,
  GradeScaleBandBody,
  UpdateAssessmentStructureBody,
} from "./assessment-structure.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-51 wire types (Slice 6 Step 0). Snake_case mirror of the shared
 * DTOs; NUMERIC(10,4) values are decimal strings, never floats.
 * `is_configured=false` is the unconfigured approved default
 * (30/40/30 = 100, pass 45, single criterion per component, default
 * grade bands) until a coordinator saves a structure.
 */

export interface AssessmentStructureWire {
  id: string | null;
  programme_id: string;
  programme_name: string;
  programme_code: string;
  academic_session_id: string;
  academic_session_label: string;
  academic_session_status: AcademicSessionStatus;
  is_configured: boolean;
  is_locked: boolean;
  total_max_marks: string;
  supervisor_max_marks: string;
  examiner_document_max_marks: string;
  examiner_defence_max_marks: string;
  pass_mark_threshold: string;
  examiner_consolidation_method: ConsolidationMethod;
  final_rounding_mode: RoundingMode;
  supervisor_criteria: AssessmentCriterionBody[];
  examiner_document_criteria: AssessmentCriterionBody[];
  examiner_defence_criteria: AssessmentCriterionBody[];
  grade_scale_bands: GradeScaleBandBody[];
  supervisor_assessment_due_utc: string | null;
  updated_by_coordinator_id: string | null;
  updated_at_utc: string | null;
}

export type GetAssessmentStructureCommand = WorkspaceCommandBase;

export interface UpdateAssessmentStructureCommand
  extends WorkspaceCommandBase {
  body: UpdateAssessmentStructureBody;
}

/**
 * F-50 examiner-facing rubric subset (FR-170 item 4, BR-17):
 * document + defence criteria only — supervisor criteria/maxima,
 * consolidation/rounding internals and the supervisor due date
 * never serialise to an examiner.
 */
export interface ExaminerAssessmentStructureWire {
  is_configured: boolean;
  is_locked: boolean;
  total_max_marks: string;
  examiner_document_max_marks: string;
  examiner_defence_max_marks: string;
  pass_mark_threshold: string;
  examiner_document_criteria: AssessmentCriterionBody[];
  examiner_defence_criteria: AssessmentCriterionBody[];
  grade_scale_bands: GradeScaleBandBody[];
}

/**
 * F-56 supervisor-facing rubric subset (FR-193/FR-198, BR-17):
 * supervisor criteria/maximum + optional OD-07 due date only —
 * examiner criteria/maxima, consolidation/rounding internals and
 * grade bands never serialise to a supervisor.
 */
export interface SupervisorAssessmentStructureWire {
  is_configured: boolean;
  is_locked: boolean;
  supervisor_max_marks: string;
  supervisor_criteria: AssessmentCriterionBody[];
  supervisor_assessment_due_utc: string | null;
}
