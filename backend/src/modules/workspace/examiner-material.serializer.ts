import type {
  AssessmentSubmissionStatus,
  DefenceScheduleDto,
  ExaminationFinalDocumentDto,
  ExaminationPackageDto,
  ExaminerAssessmentStructureDto,
  ExaminerProjectSummaryDto,
  ExaminerStudentDto,
  ProjectLifecycleStatus,
  ProjectType,
  AcademicSessionStatus,
} from "@clario/shared-contracts";

/**
 * F-50 wire serializers (Slice 6 Step 3, FR-169–FR-171). This is
 * where blindness leaks if anywhere (decision 12), so the input
 * shape itself carries no supervisor/co-examiner score, penalty,
 * feedback/discussion or intermediate-milestone field to serialise
 * — the service never loads them for these surfaces, and the
 * strict shared DTOs pin the output keys in tests. Blindness holds
 * before AND after the examiner submits (FR-171/BR-17).
 */
export interface AssembledExaminerProject {
  appointmentId: string;
  appointedAt: Date;
  projectId: string;
  projectType: ProjectType;
  approvedTopicTitle: string | null;
  abstract: string | null;
  programmeId: string;
  programmeName: string;
  programmeCode: string;
  academicSessionId: string;
  academicSessionLabel: string;
  academicSessionStatus: AcademicSessionStatus;
  lifecycleStatus: ProjectLifecycleStatus;
  groupId: string | null;
  groupCode: string | null;
  students: ExaminerStudentDto[];
  defenceSchedule: DefenceScheduleDto | null;
  /** Own assessment status only; missing row reads PENDING. */
  assessmentStatus: AssessmentSubmissionStatus;
  finalDocument: ExaminationFinalDocumentDto | null;
}

export function serializeExaminerProjectSummary(
  project: AssembledExaminerProject,
): ExaminerProjectSummaryDto {
  return {
    appointment_id: project.appointmentId,
    project_id: project.projectId,
    project_type: project.projectType,
    approved_topic_title: project.approvedTopicTitle,
    programme_id: project.programmeId,
    programme_name: project.programmeName,
    programme_code: project.programmeCode,
    academic_session_id: project.academicSessionId,
    academic_session_label: project.academicSessionLabel,
    academic_session_status: project.academicSessionStatus,
    lifecycle_status: project.lifecycleStatus,
    group_id: project.groupId,
    group_code: project.groupCode,
    students: project.students,
    defence_schedule: project.defenceSchedule,
    assessment_status: project.assessmentStatus,
    appointed_at: project.appointedAt.toISOString(),
    final_document_available: project.finalDocument !== null,
  };
}

export function serializeExaminationPackage(
  project: AssembledExaminerProject,
  assessmentStructure: ExaminerAssessmentStructureDto,
): ExaminationPackageDto {
  return {
    appointment_id: project.appointmentId,
    project_id: project.projectId,
    project_type: project.projectType,
    approved_topic_title: project.approvedTopicTitle,
    abstract: project.abstract,
    programme_id: project.programmeId,
    programme_name: project.programmeName,
    programme_code: project.programmeCode,
    academic_session_id: project.academicSessionId,
    academic_session_label: project.academicSessionLabel,
    academic_session_status: project.academicSessionStatus,
    lifecycle_status: project.lifecycleStatus,
    group_id: project.groupId,
    group_code: project.groupCode,
    students: project.students,
    final_document: project.finalDocument,
    defence_schedule: project.defenceSchedule,
    assessment_structure: assessmentStructure,
    assessment_status: project.assessmentStatus,
    appointed_at: project.appointedAt.toISOString(),
  };
}
