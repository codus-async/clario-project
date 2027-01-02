import type {
  AppointExaminersResultDto,
  AssessmentSubmissionStatus,
  ExaminationPanelDto,
  ExaminerAppointmentDto,
  ExaminerAppointmentStatus,
  ProjectExaminersDto,
} from "@clario/shared-contracts";

/**
 * F-46–F-48 wire serializers (Slice 6 Step 1). IDs, names, statuses
 * and counts only — never scores, feedback or topic content
 * (BR-17/FR-248). Examiner email/institutional ID are not serialised.
 */

export interface ExaminationPanelWire extends ExaminationPanelDto {}
export interface ExaminerAppointmentWire extends ExaminerAppointmentDto {}
export interface AppointExaminersResultWire
  extends AppointExaminersResultDto {}
export interface ProjectExaminersWire extends ProjectExaminersDto {}

export interface PanelRow {
  id: string;
  panel_name: string;
  required_examiner_count: number;
  created_at: Date;
}

export function serializePanel(
  row: PanelRow,
  activeAppointmentCount: number,
): ExaminationPanelWire {
  return {
    panel_id: row.id,
    panel_name: row.panel_name,
    required_examiner_count: row.required_examiner_count,
    active_appointment_count: activeAppointmentCount,
    created_at: row.created_at.toISOString(),
  };
}

export interface AppointmentRow {
  id: string;
  project_id: string;
  panel_id: string | null;
  examiner_user_id: string;
  status: string;
  appointed_at: Date;
  removed_at: Date | null;
}

export function serializeAppointment(
  row: AppointmentRow,
  examinerFullName: string,
  assessmentStatus: string | null,
): ExaminerAppointmentWire {
  return {
    appointment_id: row.id,
    project_id: row.project_id,
    panel_id: row.panel_id,
    examiner_user_id: row.examiner_user_id,
    examiner_full_name: examinerFullName,
    status: row.status as ExaminerAppointmentStatus,
    assessment_status:
      assessmentStatus as AssessmentSubmissionStatus | null,
    appointed_at: row.appointed_at.toISOString(),
    removed_at: row.removed_at?.toISOString() ?? null,
  };
}
