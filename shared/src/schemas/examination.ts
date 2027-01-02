import { z } from "zod";

import {
  AssessmentSubmissionStatus,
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
