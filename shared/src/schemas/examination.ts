import { z } from "zod";

import {
  AssessmentSubmissionStatus,
  DefenceScheduleStatus,
  ExaminerAppointmentStatus,
} from "../enums/contracts.js";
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
