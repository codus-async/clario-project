import { z } from "zod";

import {
  AcademicOutcome,
  AcademicSessionStatus,
  AssessmentSubmissionStatus,
  ConsolidationMethod,
  DefenceScheduleStatus,
  ExaminerAppointmentStatus,
  ProjectLifecycleStatus,
  ProjectType,
  ResultApprovalStatus,
  RoundingMode,
} from "../enums/contracts.js";
import {
  ASSESSMENT_MAX_CRITERIA_PER_COMPONENT,
  ASSESSMENT_MAX_GRADE_BANDS,
  assessmentMarksSchema,
} from "./assessment-structure.js";
import { allowedFileExtensionSchema } from "./files.js";
import { isoDateTimeUtcSchema } from "./scalars.js";

/**
 * Slice 6 Step 1 examiner appointment contracts (F-46–F-48,
 * FR-153–FR-164). Wire fields are snake_case mirrors of the backend
 * serializers. Appointment grants scoped examination access only
 * (SEC-13); no scores, feedback or topic content ever serialises here.
 */

export const examinerAppointmentStatusSchema = z.enum(
  ExaminerAppointmentStatus,
);
export const examinerAssessmentStatusSchema = z.enum(
  AssessmentSubmissionStatus,
);

/** Sanity caps: one batch, all-or-nothing (F-24 bulk precedent). */
export const EXAMINER_APPOINTMENT_MAX_EXAMINERS = 50;
export const EXAMINER_APPOINTMENT_MAX_PROJECTS = 1000;
export const EXAMINATION_PANEL_MAX_REQUIRED_EXAMINERS = 50;

export const examinationPanelDtoSchema = z.strictObject({
  panel_id: z.uuid(),
  panel_name: z.string().min(1).max(120),
  required_examiner_count: z
    .number()
    .int()
    .min(1)
    .max(EXAMINATION_PANEL_MAX_REQUIRED_EXAMINERS),
  active_appointment_count: z.number().int().min(0),
  created_at: isoDateTimeUtcSchema,
});
export type ExaminationPanelDto = z.infer<typeof examinationPanelDtoSchema>;

export const examinationPanelListDtoSchema = z.strictObject({
  items: z.array(examinationPanelDtoSchema),
});
export type ExaminationPanelListDto = z.infer<
  typeof examinationPanelListDtoSchema
>;

export const examinerAppointmentDtoSchema = z.strictObject({
  appointment_id: z.uuid(),
  project_id: z.uuid(),
  panel_id: z.uuid().nullable(),
  examiner_user_id: z.uuid(),
  examiner_full_name: z.string().min(1),
  status: examinerAppointmentStatusSchema,
  assessment_status: examinerAssessmentStatusSchema.nullable(),
  appointed_at: isoDateTimeUtcSchema,
  removed_at: isoDateTimeUtcSchema.nullable(),
});
export type ExaminerAppointmentDto = z.infer<
  typeof examinerAppointmentDtoSchema
>;

export const appointExaminersResultDtoSchema = z.strictObject({
  appointments: z.array(examinerAppointmentDtoSchema),
  appointed_count: z.number().int().min(1),
  required_examiner_count: z.number().int().min(1),
  active_examiner_count: z.number().int().min(0),
});
export type AppointExaminersResultDto = z.infer<
  typeof appointExaminersResultDtoSchema
>;

export const projectExaminersDtoSchema = z.strictObject({
  project_id: z.uuid(),
  required_examiner_count: z.number().int().min(1),
  active_examiner_count: z.number().int().min(0),
  appointments: z.array(examinerAppointmentDtoSchema),
});
export type ProjectExaminersDto = z.infer<typeof projectExaminersDtoSchema>;

/**
 * Slice 6 Step 2 defence scheduling contracts (F-49, FR-165–FR-168).
 * One schedule per project (schema unique); reschedule updates in
 * place (SCHEDULED → RESCHEDULED), cancellation deletes before
 * completion (decision 8 — no CANCELLED enum), coordinator marks
 * COMPLETED (decision 11). Times are UTC instants with the institution
 * timezone + display renderings alongside (milestone pattern);
 * `venue_location`/`instructions_notes` are nullable only so the
 * coordinator workspace variant can redact them (metadata-only,
 * decision 6) — coordinator schedule responses always carry the venue.
 */
export const defenceScheduleStatusSchema = z.enum(DefenceScheduleStatus);

/** FR-165 venue bounds; instructions cap mirrors other note fields. */
export const DEFENCE_VENUE_MIN_LENGTH = 3;
export const DEFENCE_VENUE_MAX_LENGTH = 250;
export const DEFENCE_INSTRUCTIONS_MAX_LENGTH = 5000;
/** Sanity cap: a single project defence slot, not a full-day block. */
export const DEFENCE_MAX_DURATION_MINUTES = 480;

/**
 * Decision 9: examiner/panel double-booking blocks (409), venue
 * overlap only warns — the warning rides on the mutation response.
 */
export const defenceScheduleWarningSchema = z.strictObject({
  code: z.literal("VENUE_OVERLAP"),
  message: z.string().min(1),
  conflicting_schedule_id: z.uuid(),
  conflicting_project_id: z.uuid(),
});
export type DefenceScheduleWarning = z.infer<
  typeof defenceScheduleWarningSchema
>;

export const defenceScheduleDtoSchema = z.strictObject({
  schedule_id: z.uuid(),
  project_id: z.uuid(),
  panel_id: z.uuid().nullable(),
  defence_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start_time_utc: isoDateTimeUtcSchema,
  end_time_utc: isoDateTimeUtcSchema,
  institution_timezone: z.string().min(1),
  start_display: z.string().min(1),
  end_display: z.string().min(1),
  venue_location: z
    .string()
    .min(DEFENCE_VENUE_MIN_LENGTH)
    .max(DEFENCE_VENUE_MAX_LENGTH)
    .nullable(),
  instructions_notes: z
    .string()
    .max(DEFENCE_INSTRUCTIONS_MAX_LENGTH)
    .nullable(),
  status: defenceScheduleStatusSchema,
  warnings: z.array(defenceScheduleWarningSchema),
  created_at: isoDateTimeUtcSchema,
  updated_at: isoDateTimeUtcSchema,
});
export type DefenceScheduleDto = z.infer<typeof defenceScheduleDtoSchema>;

export const defenceScheduleListDtoSchema = z.strictObject({
  items: z.array(defenceScheduleDtoSchema),
});
export type DefenceScheduleListDto = z.infer<
  typeof defenceScheduleListDtoSchema
>;

/**
 * Slice 6 Step 3 examiner material access contracts (F-50,
 * FR-169–FR-171, BR-17 blindness, decision 12). The list/package
 * serializers are pinned by these strict DTOs: no supervisor or
 * co-examiner scores, no late penalty, no supervisory
 * feedback/discussions, no intermediate milestone material and no
 * supervisor rubric ever serialise here — before or after the
 * examiner submits (FR-171/BR-17 are stricter than the plan's
 * pre-submit wording). The only document exposed is the approved
 * final version (FR-107 examination document), downloaded through
 * the F-77 document route.
 */
export const examinerProjectTypeSchema = z.enum(ProjectType);
export const examinerProjectLifecycleStatusSchema = z.enum(
  ProjectLifecycleStatus,
);
export const examinerAcademicSessionStatusSchema = z.enum(
  AcademicSessionStatus,
);

export const examinerStudentDtoSchema = z.strictObject({
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  full_name: z.string().min(1),
  matriculation_number: z.string().min(1),
  is_designated_submitter: z.boolean(),
});
export type ExaminerStudentDto = z.infer<typeof examinerStudentDtoSchema>;

export const examinerProjectSummaryDtoSchema = z.strictObject({
  appointment_id: z.uuid(),
  project_id: z.uuid(),
  project_type: examinerProjectTypeSchema,
  approved_topic_title: z.string().min(1).max(300).nullable(),
  programme_id: z.uuid(),
  programme_name: z.string().min(1),
  programme_code: z.string().min(1),
  academic_session_id: z.uuid(),
  academic_session_label: z.string().min(1),
  academic_session_status: examinerAcademicSessionStatusSchema,
  lifecycle_status: examinerProjectLifecycleStatusSchema,
  group_id: z.uuid().nullable(),
  group_code: z.string().min(1).nullable(),
  students: z.array(examinerStudentDtoSchema),
  defence_schedule: defenceScheduleDtoSchema.nullable(),
  /** The examiner's OWN assessment status only (BR-17). */
  assessment_status: examinerAssessmentStatusSchema,
  appointed_at: isoDateTimeUtcSchema,
  /** True once the approved final version exists (FR-107). */
  final_document_available: z.boolean(),
});
export type ExaminerProjectSummaryDto = z.infer<
  typeof examinerProjectSummaryDtoSchema
>;

export const examinerProjectListDtoSchema = z.strictObject({
  items: z.array(examinerProjectSummaryDtoSchema),
  next_cursor: z.uuid().nullable(),
  has_more: z.boolean(),
  limit: z.number().int().min(1),
  total_assigned_projects: z.number().int().min(0),
});
export type ExaminerProjectListDto = z.infer<
  typeof examinerProjectListDtoSchema
>;

export const examinationFinalDocumentDtoSchema = z.strictObject({
  submission_version_id: z.uuid(),
  storage_object_id: z.uuid(),
  version_number: z.number().int().min(1),
  file_name: z.string().min(1),
  validated_extension: allowedFileExtensionSchema,
  validated_mime_type: z.string().min(1),
  file_size_bytes: z.number().int().min(0),
  server_receipt_at: isoDateTimeUtcSchema,
  approved_at: isoDateTimeUtcSchema.nullable(),
  download_path: z.string().min(1),
});
export type ExaminationFinalDocumentDto = z.infer<
  typeof examinationFinalDocumentDtoSchema
>;

export const examinerCriterionDtoSchema = z.strictObject({
  criterion_id: z.string().min(1).max(64),
  title: z.string().min(1).max(150),
  description: z.string().min(1).max(2_000).nullable(),
  max_marks: assessmentMarksSchema,
  sequence_order: z
    .number()
    .int()
    .min(1)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
});
export type ExaminerCriterionDto = z.infer<typeof examinerCriterionDtoSchema>;

export const examinerGradeBandDtoSchema = z.strictObject({
  letter_grade: z.string().min(1).max(5),
  min_score: assessmentMarksSchema,
  max_score: assessmentMarksSchema,
  outcome: z.enum(AcademicOutcome),
});
export type ExaminerGradeBandDto = z.infer<typeof examinerGradeBandDtoSchema>;

/**
 * Examiner-facing rubric subset (FR-170 item 4): document + defence
 * criteria only. Supervisor criteria/maxima, consolidation and
 * rounding internals are deliberately absent (BR-17).
 */
export const examinerAssessmentStructureDtoSchema = z.strictObject({
  is_configured: z.boolean(),
  is_locked: z.boolean(),
  total_max_marks: assessmentMarksSchema,
  examiner_document_max_marks: assessmentMarksSchema,
  examiner_defence_max_marks: assessmentMarksSchema,
  pass_mark_threshold: assessmentMarksSchema,
  examiner_document_criteria: z
    .array(examinerCriterionDtoSchema)
    .min(1)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  examiner_defence_criteria: z
    .array(examinerCriterionDtoSchema)
    .min(1)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  grade_scale_bands: z
    .array(examinerGradeBandDtoSchema)
    .min(1)
    .max(ASSESSMENT_MAX_GRADE_BANDS),
});
export type ExaminerAssessmentStructureDto = z.infer<
  typeof examinerAssessmentStructureDtoSchema
>;

export const examinationPackageDtoSchema = z.strictObject({
  appointment_id: z.uuid(),
  project_id: z.uuid(),
  project_type: examinerProjectTypeSchema,
  approved_topic_title: z.string().min(1).max(300).nullable(),
  /** Approved proposal problem statement/abstract (FR-170 item 1). */
  abstract: z.string().min(1).nullable(),
  programme_id: z.uuid(),
  programme_name: z.string().min(1),
  programme_code: z.string().min(1),
  academic_session_id: z.uuid(),
  academic_session_label: z.string().min(1),
  academic_session_status: examinerAcademicSessionStatusSchema,
  lifecycle_status: examinerProjectLifecycleStatusSchema,
  group_id: z.uuid().nullable(),
  group_code: z.string().min(1).nullable(),
  students: z.array(examinerStudentDtoSchema),
  /** Null until the final version is approved (FR-107). */
  final_document: examinationFinalDocumentDtoSchema.nullable(),
  defence_schedule: defenceScheduleDtoSchema.nullable(),
  assessment_structure: examinerAssessmentStructureDtoSchema,
  /** The examiner's OWN assessment status only (BR-17). */
  assessment_status: examinerAssessmentStatusSchema,
  appointed_at: isoDateTimeUtcSchema,
});
export type ExaminationPackageDto = z.infer<
  typeof examinationPackageDtoSchema
>;

/**
 * Slice 6 Step 4 examiner assessment contracts (F-52–F-55,
 * FR-178–FR-192, BR-17/BR-21). The examiner's OWN assessment only:
 * supervisor/co-examiner scores, late penalties and supervisory
 * feedback never serialise here, before or after submission.
 * Scores are exact NUMERIC(10,4) strings; subtotals/total are
 * computed server-side in integer ten-thousandths (FR-184/FR-186).
 */
export const EXAMINER_FEEDBACK_MIN_LENGTH = 20;
export const EXAMINER_FEEDBACK_MAX_LENGTH = 5_000;
export const EXAMINER_CRITERION_COMMENT_MAX_LENGTH = 2_000;
export const ASSESSMENT_EDIT_REASON_MIN_LENGTH = 10;
export const ASSESSMENT_EDIT_REASON_MAX_LENGTH = 500;

export const examinerCriterionScoreDtoSchema = z.strictObject({
  criterion_id: z.string().min(1).max(64),
  awarded_score: assessmentMarksSchema,
  max_marks: assessmentMarksSchema,
  comment: z
    .string()
    .max(EXAMINER_CRITERION_COMMENT_MAX_LENGTH)
    .nullable(),
});
export type ExaminerCriterionScoreDto = z.infer<
  typeof examinerCriterionScoreDtoSchema
>;

export const examinerAssessmentDtoSchema = z.strictObject({
  assessment_id: z.uuid(),
  appointment_id: z.uuid(),
  project_id: z.uuid(),
  status: examinerAssessmentStatusSchema,
  document_criterion_scores: z
    .array(examinerCriterionScoreDtoSchema)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  document_subtotal_score: assessmentMarksSchema,
  document_max_marks: assessmentMarksSchema,
  defence_criterion_scores: z
    .array(examinerCriterionScoreDtoSchema)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  defence_subtotal_score: assessmentMarksSchema,
  defence_max_marks: assessmentMarksSchema,
  examiner_total_score: assessmentMarksSchema,
  examiner_max_marks: assessmentMarksSchema,
  formal_examination_feedback: z
    .string()
    .max(EXAMINER_FEEDBACK_MAX_LENGTH)
    .nullable(),
  evaluated_final_submission_version_id: z.uuid().nullable(),
  revision_number: z.number().int().min(1),
  edit_reason: z
    .string()
    .max(ASSESSMENT_EDIT_REASON_MAX_LENGTH)
    .nullable(),
  result_approval_status: z.enum(ResultApprovalStatus),
  submitted_at: isoDateTimeUtcSchema.nullable(),
  last_edited_at: isoDateTimeUtcSchema.nullable(),
  updated_at: isoDateTimeUtcSchema,
});
export type ExaminerAssessmentDto = z.infer<
  typeof examinerAssessmentDtoSchema
>;

/**
 * Slice 6 Step 5 supervisor performance assessment contracts
 * (F-56/F-39, FR-129–FR-132, FR-193–FR-198, BR-17/BR-18/BR-21).
 * Per-student by construction: an individual project carries one
 * sheet, a group project one sheet per ACTIVE member, each with
 * its own criterion scores/feedback/total (F-39). Examiner scores,
 * late penalties and co-member sheets never serialise to anyone
 * else (BR-17/FR-121); the supervisor sees only their own sheets
 * for the project. Scores are exact NUMERIC(10,4) strings; the
 * total is computed server-side in integer ten-thousandths and
 * client totals are rejected by the strict boundary schemas.
 */
/** F-56 qualitative feedback bounds (spec §D validations). */
export const SUPERVISOR_FEEDBACK_MIN_LENGTH = 15;
export const SUPERVISOR_FEEDBACK_MAX_LENGTH = 3_000;
export const SUPERVISOR_CRITERION_COMMENT_MAX_LENGTH = 2_000;

export const supervisorCriterionScoreDtoSchema = z.strictObject({
  criterion_id: z.string().min(1).max(64),
  awarded_score: assessmentMarksSchema,
  max_marks: assessmentMarksSchema,
  comment: z
    .string()
    .max(SUPERVISOR_CRITERION_COMMENT_MAX_LENGTH)
    .nullable(),
});
export type SupervisorCriterionScoreDto = z.infer<
  typeof supervisorCriterionScoreDtoSchema
>;

/**
 * Supervisor-facing rubric subset (FR-193/FR-198): supervisor
 * criteria/maximum + optional due date only. Examiner criteria,
 * consolidation/rounding internals and grade bands are absent
 * (BR-17 independence).
 */
export const supervisorAssessmentStructureDtoSchema = z.strictObject({
  is_configured: z.boolean(),
  is_locked: z.boolean(),
  supervisor_max_marks: assessmentMarksSchema,
  supervisor_criteria: z
    .array(examinerCriterionDtoSchema)
    .min(1)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  /** Optional OD-07 due date; overdue is flagged, never a hard block. */
  supervisor_assessment_due_utc: isoDateTimeUtcSchema.nullable(),
});
export type SupervisorAssessmentStructureDto = z.infer<
  typeof supervisorAssessmentStructureDtoSchema
>;

/**
 * One student's sheet. `assessment_id`/`supervisor_user_id`/
 * `updated_at` are null until first draft/submit (the sheet is
 * generated per student on read, FR-129, without a write).
 * `supervisor_user_id` records who last scored; after reassignment
 * the ACTIVE supervisor inherits the sheet (decision 14).
 */
export const supervisorAssessmentDtoSchema = z.strictObject({
  assessment_id: z.uuid().nullable(),
  project_id: z.uuid(),
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  student_full_name: z.string().min(1),
  matriculation_number: z.string().min(1),
  is_designated_submitter: z.boolean(),
  supervisor_user_id: z.uuid().nullable(),
  status: examinerAssessmentStatusSchema,
  criterion_scores: z
    .array(supervisorCriterionScoreDtoSchema)
    .max(ASSESSMENT_MAX_CRITERIA_PER_COMPONENT),
  supervisor_total_score: assessmentMarksSchema,
  supervisor_max_marks: assessmentMarksSchema,
  qualitative_feedback: z
    .string()
    .max(SUPERVISOR_FEEDBACK_MAX_LENGTH)
    .nullable(),
  revision_number: z.number().int().min(1),
  edit_reason: z
    .string()
    .max(ASSESSMENT_EDIT_REASON_MAX_LENGTH)
    .nullable(),
  result_approval_status: z.enum(ResultApprovalStatus),
  submitted_at: isoDateTimeUtcSchema.nullable(),
  last_edited_at: isoDateTimeUtcSchema.nullable(),
  updated_at: isoDateTimeUtcSchema.nullable(),
});
export type SupervisorAssessmentDto = z.infer<
  typeof supervisorAssessmentDtoSchema
>;

/** `GET /supervisor/projects/{id}/assessments` (FR-129/FR-194). */
export const supervisorAssessmentsDtoSchema = z.strictObject({
  project_id: z.uuid(),
  project_type: examinerProjectTypeSchema,
  lifecycle_status: examinerProjectLifecycleStatusSchema,
  result_approval_status: z.enum(ResultApprovalStatus),
  assessment_structure: supervisorAssessmentStructureDtoSchema,
  student_count: z.number().int().min(0),
  submitted_count: z.number().int().min(0),
  /** Due date passed with sheets outstanding (FR-198; Step 6 monitoring). */
  is_overdue: z.boolean(),
  assessments: z.array(supervisorAssessmentDtoSchema),
});
export type SupervisorAssessmentsDto = z.infer<
  typeof supervisorAssessmentsDtoSchema
>;

/**
 * Slice 6 Step 6 assessment completion monitoring + consolidation
 * contracts (F-57/F-58, FR-199–FR-203, BR-20/BR-NEW-02). Coordinator
 * scope only: scores and submitted-sheet feedback serialise here and
 * nowhere else before publication (IA/PA PEP-denied, BR-17/BR-25).
 * Marks are exact NUMERIC(10,4) strings; `final_rounded_score` is
 * the NUMERIC(10,2) stored final (2dp string). Consolidation is
 * arithmetic mean only (decision 15); the exact mean is carried as
 * an integer ten-thousandth numerator over the examiner count, so
 * non-terminating means never pass through a float or a premature
 * 4dp rounding before the final rounding step (NFR-DOM).
 */
export const assessmentReadinessStatusSchema = z.enum([
  "AWAITING_ASSESSMENTS",
  "READY_FOR_CONSOLIDATION",
  "CONSOLIDATED_PENDING_APPROVAL",
  "PENDING_COORDINATOR_REAPPROVAL",
  "APPROVED_READY_FOR_PUBLICATION",
  "PUBLISHED",
]);
export type AssessmentReadinessStatus = z.infer<
  typeof assessmentReadinessStatusSchema
>;

/** NUMERIC(10,2) final score string, e.g. "85.00". */
export const finalRoundedScoreSchema = z
  .string()
  .regex(/^\d+\.\d{2}$/)
  .refine((value) => Number(value.replace(".", "")) <= 100_000, {
    message: "Must be at most 1000.00.",
  });

export const monitoringExaminerDtoSchema = z.strictObject({
  appointment_id: z.uuid(),
  examiner_user_id: z.uuid(),
  examiner_full_name: z.string().min(1),
  assessment_status: examinerAssessmentStatusSchema,
  /** Coordinator-only; null until submitted (FR-199/FR-200). */
  document_subtotal_score: assessmentMarksSchema.nullable(),
  defence_subtotal_score: assessmentMarksSchema.nullable(),
  examiner_total_score: assessmentMarksSchema.nullable(),
  submitted_at: isoDateTimeUtcSchema.nullable(),
});
export type MonitoringExaminerDto = z.infer<
  typeof monitoringExaminerDtoSchema
>;

export const monitoringStudentDtoSchema = z.strictObject({
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  full_name: z.string().min(1),
  matriculation_number: z.string().min(1),
  is_designated_submitter: z.boolean(),
  supervisor_assessment_status: examinerAssessmentStatusSchema,
  /** Coordinator-only; null until submitted (F-39). */
  supervisor_total_score: assessmentMarksSchema.nullable(),
  consolidated_result: z
    .strictObject({
      final_rounded_score: finalRoundedScoreSchema,
      letter_grade: z.string().min(1).max(10),
      academic_outcome: z.enum(AcademicOutcome),
    })
    .nullable(),
});
export type MonitoringStudentDto = z.infer<typeof monitoringStudentDtoSchema>;

export const assessmentMonitoringProjectDtoSchema = z.strictObject({
  project_id: z.uuid(),
  project_type: examinerProjectTypeSchema,
  group_id: z.uuid().nullable(),
  group_code: z.string().min(1).nullable(),
  approved_topic_title: z.string().min(1).max(300).nullable(),
  lifecycle_status: examinerProjectLifecycleStatusSchema,
  result_approval_status: z.enum(ResultApprovalStatus),
  readiness_status: assessmentReadinessStatusSchema,
  assigned_supervisor_user_id: z.uuid().nullable(),
  assigned_supervisor_name: z.string().min(1).nullable(),
  required_examiner_count: z.number().int().min(1),
  appointed_examiner_count: z.number().int().min(0),
  submitted_examiner_count: z.number().int().min(0),
  pending_examiner_count: z.number().int().min(0),
  examiners: z.array(monitoringExaminerDtoSchema),
  student_count: z.number().int().min(0),
  supervisor_submitted_count: z.number().int().min(0),
  supervisor_pending_count: z.number().int().min(0),
  students: z.array(monitoringStudentDtoSchema),
  supervisor_assessment_due_utc: isoDateTimeUtcSchema.nullable(),
  /** Due date passed with supervisor sheets outstanding (FR-198). */
  is_supervisor_overdue: z.boolean(),
  is_complete: z.boolean(),
  consolidated_student_count: z.number().int().min(0),
});
export type AssessmentMonitoringProjectDto = z.infer<
  typeof assessmentMonitoringProjectDtoSchema
>;

/** `GET /coordinator/assessments/monitoring` (FR-199/FR-201). */
export const assessmentMonitoringDtoSchema = z.strictObject({
  programme_id: z.uuid(),
  programme_name: z.string().min(1),
  programme_code: z.string().min(1),
  academic_session_id: z.uuid(),
  academic_session_label: z.string().min(1),
  academic_session_status: examinerAcademicSessionStatusSchema,
  supervisor_assessment_due_utc: isoDateTimeUtcSchema.nullable(),
  aggregates: z.strictObject({
    total_projects: z.number().int().min(0),
    awaiting_assessments: z.number().int().min(0),
    ready_for_consolidation: z.number().int().min(0),
    consolidated_pending_approval: z.number().int().min(0),
    pending_coordinator_reapproval: z.number().int().min(0),
    approved_unpublished: z.number().int().min(0),
    published: z.number().int().min(0),
    incomplete_examiner_projects: z.number().int().min(0),
    incomplete_supervisor_projects: z.number().int().min(0),
    overdue_supervisor_projects: z.number().int().min(0),
    no_examiners_appointed_projects: z.number().int().min(0),
  }),
  items: z.array(assessmentMonitoringProjectDtoSchema),
  next_cursor: z.uuid().nullable(),
  has_more: z.boolean(),
  limit: z.number().int().min(1),
  filtered_total: z.number().int().min(0),
});
export type AssessmentMonitoringDto = z.infer<
  typeof assessmentMonitoringDtoSchema
>;

export const consolidatedExaminerSheetDtoSchema = z.strictObject({
  appointment_id: z.uuid(),
  assessment_id: z.uuid().nullable(),
  examiner_user_id: z.uuid(),
  examiner_full_name: z.string().min(1),
  status: examinerAssessmentStatusSchema,
  document_criterion_scores: z.array(examinerCriterionScoreDtoSchema),
  document_subtotal_score: assessmentMarksSchema.nullable(),
  defence_criterion_scores: z.array(examinerCriterionScoreDtoSchema),
  defence_subtotal_score: assessmentMarksSchema.nullable(),
  examiner_total_score: assessmentMarksSchema.nullable(),
  formal_examination_feedback: z
    .string()
    .max(EXAMINER_FEEDBACK_MAX_LENGTH)
    .nullable(),
  revision_number: z.number().int().min(1),
  edit_reason: z.string().max(ASSESSMENT_EDIT_REASON_MAX_LENGTH).nullable(),
  submitted_at: isoDateTimeUtcSchema.nullable(),
  last_edited_at: isoDateTimeUtcSchema.nullable(),
});
export type ConsolidatedExaminerSheetDto = z.infer<
  typeof consolidatedExaminerSheetDtoSchema
>;

export const consolidatedSupervisorSheetDtoSchema = z.strictObject({
  assessment_id: z.uuid().nullable(),
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  student_full_name: z.string().min(1),
  matriculation_number: z.string().min(1),
  supervisor_user_id: z.uuid().nullable(),
  supervisor_full_name: z.string().min(1).nullable(),
  status: examinerAssessmentStatusSchema,
  criterion_scores: z.array(supervisorCriterionScoreDtoSchema),
  supervisor_total_score: assessmentMarksSchema.nullable(),
  qualitative_feedback: z.string().max(SUPERVISOR_FEEDBACK_MAX_LENGTH).nullable(),
  revision_number: z.number().int().min(1),
  edit_reason: z.string().max(ASSESSMENT_EDIT_REASON_MAX_LENGTH).nullable(),
  submitted_at: isoDateTimeUtcSchema.nullable(),
  last_edited_at: isoDateTimeUtcSchema.nullable(),
});
export type ConsolidatedSupervisorSheetDto = z.infer<
  typeof consolidatedSupervisorSheetDtoSchema
>;

export const consolidatedLatePenaltyDtoSchema = z.strictObject({
  penalty_id: z.uuid(),
  submission_version_id: z.uuid(),
  milestone_id: z.uuid(),
  milestone_title: z.string().min(1),
  milestone_type: z.string().min(1),
  version_number: z.number().int().min(1),
  calculated_penalty_marks: assessmentMarksSchema,
  overridden_penalty_marks: assessmentMarksSchema.nullable(),
  effective_penalty_marks: assessmentMarksSchema,
  override_status: z.enum(["ACTIVE", "OVERRIDDEN", "WAIVED"]),
  /** One penalty per milestone counts: approved version, else latest. */
  counted_in_consolidation: z.boolean(),
});
export type ConsolidatedLatePenaltyDto = z.infer<
  typeof consolidatedLatePenaltyDtoSchema
>;

export const coordinatorConsolidatedResultDtoSchema = z.strictObject({
  consolidated_result_id: z.uuid(),
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  student_full_name: z.string().min(1),
  matriculation_number: z.string().min(1),
  consolidated_examiner_document_score: assessmentMarksSchema,
  consolidated_examiner_defence_score: assessmentMarksSchema,
  consolidated_examiner_total_score: assessmentMarksSchema,
  individual_supervisor_score: assessmentMarksSchema,
  gross_score: assessmentMarksSchema,
  effective_late_penalty: assessmentMarksSchema,
  net_unrounded_score: assessmentMarksSchema,
  final_rounded_score: finalRoundedScoreSchema,
  letter_grade: z.string().min(1).max(10),
  academic_outcome: z.enum(AcademicOutcome),
  consolidation_method: z.enum(ConsolidationMethod),
  final_rounding_mode: z.enum(RoundingMode),
  is_published: z.boolean(),
  consolidated_at: isoDateTimeUtcSchema,
  updated_at: isoDateTimeUtcSchema,
});
export type CoordinatorConsolidatedResultDto = z.infer<
  typeof coordinatorConsolidatedResultDtoSchema
>;

/**
 * `GET /coordinator/projects/{id}/consolidated-sheet` and the
 * `POST .../consolidate` refresh response (FR-200/FR-202/FR-203).
 */
export const consolidatedSheetDtoSchema = z.strictObject({
  project_id: z.uuid(),
  project_type: examinerProjectTypeSchema,
  group_id: z.uuid().nullable(),
  group_code: z.string().min(1).nullable(),
  approved_topic_title: z.string().min(1).max(300).nullable(),
  lifecycle_status: examinerProjectLifecycleStatusSchema,
  result_approval_status: z.enum(ResultApprovalStatus),
  readiness_status: assessmentReadinessStatusSchema,
  is_complete: z.boolean(),
  required_examiner_count: z.number().int().min(1),
  appointed_examiner_count: z.number().int().min(0),
  submitted_examiner_count: z.number().int().min(0),
  student_count: z.number().int().min(0),
  supervisor_submitted_count: z.number().int().min(0),
  supervisor_assessment_due_utc: isoDateTimeUtcSchema.nullable(),
  is_supervisor_overdue: z.boolean(),
  assessment_structure: z.strictObject({
    is_configured: z.boolean(),
    is_locked: z.boolean(),
    total_max_marks: assessmentMarksSchema,
    supervisor_max_marks: assessmentMarksSchema,
    examiner_document_max_marks: assessmentMarksSchema,
    examiner_defence_max_marks: assessmentMarksSchema,
    pass_mark_threshold: assessmentMarksSchema,
    examiner_consolidation_method: z.enum(ConsolidationMethod),
    final_rounding_mode: z.enum(RoundingMode),
    grade_scale_bands: z.array(examinerGradeBandDtoSchema),
  }),
  examiner_sheets: z.array(consolidatedExaminerSheetDtoSchema),
  supervisor_sheets: z.array(consolidatedSupervisorSheetDtoSchema),
  late_penalties: z.array(consolidatedLatePenaltyDtoSchema),
  effective_late_penalty_total: assessmentMarksSchema,
  /** Null until consolidation has run for every student. */
  consolidated_examiner_document_score: assessmentMarksSchema.nullable(),
  consolidated_examiner_defence_score: assessmentMarksSchema.nullable(),
  consolidated_examiner_total_score: assessmentMarksSchema.nullable(),
  results: z.array(coordinatorConsolidatedResultDtoSchema),
  missing: z.strictObject({
    examiner_user_ids: z.array(z.uuid()),
    examiners_short_of_required: z.number().int().min(0),
    student_registration_ids: z.array(z.uuid()),
  }),
});
export type ConsolidatedSheetDto = z.infer<typeof consolidatedSheetDtoSchema>;

/** `POST /coordinator/projects/{id}/assessments/reminder` (FR-201). */
export const assessmentReminderResultDtoSchema = z.strictObject({
  project_id: z.uuid(),
  recipient_type: z.enum(["EXAMINER", "SUPERVISOR"]),
  recipient_user_id: z.uuid(),
  outstanding_count: z.number().int().min(1),
  reminder_sent: z.literal(true),
});
export type AssessmentReminderResultDto = z.infer<
  typeof assessmentReminderResultDtoSchema
>;

/**
 * Slice 6 Step 7 approval/publication/breakdown/completion
 * contracts (F-59–F-62, FR-204–FR-218, decisions 17–20).
 * Coordinator bulk actions are all-or-nothing per call; per-project
 * publication is allowed (decision 17, FR-208) with programme
 * completeness reported as a warning, never a gate. Student
 * breakdown is own-result only: examiner sheets are anonymised
 * "Examiner 1/2" with no examiner user id/name (decision 18), the
 * supervisor is named, and no other group member's supervisor
 * score/feedback ever serialises (FR-121/FR-214). Marks are exact
 * NUMERIC strings. Completion: the five FR-216 condition flags are
 * literal (condition 5 is published AND passed); lifecycle/status
 * completion is terminal on publication when conditions 1–4 hold,
 * including a FAIL outcome (decision 19) — so a failed student is
 * COMPLETED with academic_outcome FAIL and condition 5 false.
 */
export const RESULTS_BULK_MAX_PROJECTS = 1000;

export const resultActionStudentDtoSchema = z.strictObject({
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  final_rounded_score: finalRoundedScoreSchema,
  letter_grade: z.string().min(1).max(10),
  academic_outcome: z.enum(AcademicOutcome),
});
export type ResultActionStudentDto = z.infer<
  typeof resultActionStudentDtoSchema
>;

export const approveResultsResultDtoSchema = z.strictObject({
  programme_id: z.uuid(),
  academic_session_id: z.uuid(),
  approved_count: z.number().int().min(1),
  items: z.array(
    z.strictObject({
      project_id: z.uuid(),
      lifecycle_status: z.enum(ProjectLifecycleStatus),
      result_approval_status: z.enum(ResultApprovalStatus),
      approved_at: isoDateTimeUtcSchema,
      student_count: z.number().int().min(1),
      students: z.array(resultActionStudentDtoSchema),
    }),
  ),
});
export type ApproveResultsResultDto = z.infer<
  typeof approveResultsResultDtoSchema
>;

/** `POST /coordinator/projects/publish-results` (FR-208–FR-211). */
export const publishResultsResultDtoSchema = z.strictObject({
  programme_id: z.uuid(),
  academic_session_id: z.uuid(),
  published_count: z.number().int().min(1),
  items: z.array(
    z.strictObject({
      project_id: z.uuid(),
      lifecycle_status: z.enum(ProjectLifecycleStatus),
      result_approval_status: z.enum(ResultApprovalStatus),
      published_at: isoDateTimeUtcSchema,
      student_count: z.number().int().min(1),
      students: z.array(resultActionStudentDtoSchema),
    }),
  ),
  /** Decision 17: warning only — unpublished projects never block. */
  programme_completeness: z.strictObject({
    total_projects: z.number().int().min(0),
    published_projects: z.number().int().min(0),
    unpublished_projects: z.number().int().min(0),
    is_complete: z.boolean(),
    warning: z.string().min(1).nullable(),
  }),
});
export type PublishResultsResultDto = z.infer<
  typeof publishResultsResultDtoSchema
>;

export const completionConditionsDtoSchema = z.strictObject({
  topic_approved: z.boolean(),
  interim_milestones_approved: z.boolean(),
  final_submission_approved: z.boolean(),
  assessments_completed: z.boolean(),
  result_published_and_passed: z.boolean(),
});
export type CompletionConditionsDto = z.infer<
  typeof completionConditionsDtoSchema
>;

export const completionStatusValueSchema = z.enum([
  "IN_PROGRESS",
  "COMPLETED",
]);
export type CompletionStatusValue = z.infer<
  typeof completionStatusValueSchema
>;

/** `GET /student/projects/{id}/completion-status` (FR-216–FR-218). */
export const studentCompletionStatusDtoSchema = z.strictObject({
  project_id: z.uuid(),
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  lifecycle_status: z.enum(ProjectLifecycleStatus),
  result_approval_status: z.enum(ResultApprovalStatus),
  conditions: completionConditionsDtoSchema,
  /** All five literal FR-216 flags true (implies PASS). */
  all_conditions_met: z.boolean(),
  /** Terminal completion incl. FAIL on publication (decision 19). */
  status: completionStatusValueSchema,
  is_completed: z.boolean(),
  academic_outcome: z.enum(AcademicOutcome).nullable(),
  letter_grade: z.string().min(1).max(10).nullable(),
  published_at: isoDateTimeUtcSchema.nullable(),
});
export type StudentCompletionStatusDto = z.infer<
  typeof studentCompletionStatusDtoSchema
>;

/** `GET /student/projects/{id}/result-breakdown` (FR-213/FR-214). */
export const studentResultBreakdownDtoSchema = z.strictObject({
  project_id: z.uuid(),
  project_type: examinerProjectTypeSchema,
  group_id: z.uuid().nullable(),
  group_code: z.string().min(1).nullable(),
  approved_topic_title: z.string().min(1).max(300).nullable(),
  student_registration_id: z.uuid(),
  student_user_id: z.uuid(),
  matriculation_number: z.string().min(1),
  lifecycle_status: z.enum(ProjectLifecycleStatus),
  result_approval_status: z.enum(ResultApprovalStatus),
  published_at: isoDateTimeUtcSchema,
  supervisor: z.strictObject({
    supervisor_user_id: z.uuid().nullable(),
    supervisor_full_name: z.string().min(1).nullable(),
    score: assessmentMarksSchema,
    max_marks: assessmentMarksSchema,
    criterion_scores: z.array(supervisorCriterionScoreDtoSchema),
    qualitative_feedback: z
      .string()
      .max(SUPERVISOR_FEEDBACK_MAX_LENGTH)
      .nullable(),
  }),
  /** Anonymised (decision 18): label only, never id/name. */
  examiners: z.array(
    z.strictObject({
      label: z.string().regex(/^Examiner [1-9]\d*$/),
      document_score: assessmentMarksSchema,
      document_max_marks: assessmentMarksSchema,
      document_criterion_scores: z.array(examinerCriterionScoreDtoSchema),
      defence_score: assessmentMarksSchema,
      defence_max_marks: assessmentMarksSchema,
      defence_criterion_scores: z.array(examinerCriterionScoreDtoSchema),
      total_score: assessmentMarksSchema,
      formal_examination_feedback: z
        .string()
        .max(EXAMINER_FEEDBACK_MAX_LENGTH)
        .nullable(),
    }),
  ),
  consolidated: z.strictObject({
    examiner_document_score: assessmentMarksSchema,
    examiner_document_max_marks: assessmentMarksSchema,
    examiner_defence_score: assessmentMarksSchema,
    examiner_defence_max_marks: assessmentMarksSchema,
    examiner_total_score: assessmentMarksSchema,
    consolidation_method: z.enum(ConsolidationMethod),
    individual_supervisor_score: assessmentMarksSchema,
    gross_score: assessmentMarksSchema,
    effective_late_penalty: assessmentMarksSchema,
    net_unrounded_score: assessmentMarksSchema,
    final_rounded_score: finalRoundedScoreSchema,
    total_max_marks: assessmentMarksSchema,
    pass_mark_threshold: assessmentMarksSchema,
    letter_grade: z.string().min(1).max(10),
    academic_outcome: z.enum(AcademicOutcome),
  }),
  completion: z.strictObject({
    conditions: completionConditionsDtoSchema,
    all_conditions_met: z.boolean(),
    status: completionStatusValueSchema,
    is_completed: z.boolean(),
  }),
});
export type StudentResultBreakdownDto = z.infer<
  typeof studentResultBreakdownDtoSchema
>;
