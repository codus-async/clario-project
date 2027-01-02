import {
  EXAMINATION_PANEL_MAX_REQUIRED_EXAMINERS,
  EXAMINER_APPOINTMENT_MAX_EXAMINERS,
  EXAMINER_APPOINTMENT_MAX_PROJECTS,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-46–F-48 examiner appointment request-boundary schemas (Slice 6
 * Step 1). Shape only — scope fields are rejected (tenant from
 * session, programme/session from the appointment, BR-01/BR-03).
 * Eligibility (decision 5), independence (BR-16), lifecycle gates and
 * bulk atomicity stay in the service under the lifecycle lock.
 */

function uniqueIds(max: number, field: string) {
  return z
    .array(z.uuid())
    .min(1, `${field} must contain at least one id.`)
    .max(max, `${field} must contain at most ${String(max)} ids.`)
    .refine((ids) => new Set(ids).size === ids.length, {
      message: `${field} must not contain duplicates.`,
    });
}

/** `POST /coordinator/examination-panels` (FR-158/FR-159). */
export const createExaminationPanelBodySchema = z.strictObject({
  panel_name: z.string().trim().min(1).max(120),
  required_examiner_count: z
    .number()
    .int()
    .min(1)
    .max(EXAMINATION_PANEL_MAX_REQUIRED_EXAMINERS),
});
export type CreateExaminationPanelBody = z.infer<
  typeof createExaminationPanelBodySchema
>;

/**
 * `POST /coordinator/projects/{project_id}/examiners` (FR-153–FR-156):
 * appoint 1..M examiners to one project, optionally under a panel.
 */
export const appointExaminersBodySchema = z.strictObject({
  examiner_user_ids: uniqueIds(
    EXAMINER_APPOINTMENT_MAX_EXAMINERS,
    "examiner_user_ids",
  ),
  panel_id: z.uuid().nullable().default(null),
});
export type AppointExaminersBody = z.infer<typeof appointExaminersBodySchema>;

/**
 * `POST /coordinator/projects/assign-examiner` (FR-155): one examiner
 * to many projects, all-or-nothing (F-24 bulk precedent).
 */
export const assignExaminerBodySchema = z.strictObject({
  examiner_user_id: z.uuid(),
  project_ids: uniqueIds(
    EXAMINER_APPOINTMENT_MAX_PROJECTS,
    "project_ids",
  ),
  panel_id: z.uuid().nullable().default(null),
});
export type AssignExaminerBody = z.infer<typeof assignExaminerBodySchema>;

export const projectExaminerParamsSchema = z.strictObject({
  project_id: z.uuid(),
  appointment_id: z.uuid(),
});
export type ProjectExaminerParams = z.infer<
  typeof projectExaminerParamsSchema
>;

/**
 * `DELETE /coordinator/projects/{project_id}/examiners/{appointment_id}`
 * (FR-157, decision 7): soft-remove with a mandatory reason; never a
 * hard delete.
 */
export const removeExaminerBodySchema = z.strictObject({
  reason: z.string().trim().min(10).max(500),
});
export type RemoveExaminerBody = z.infer<typeof removeExaminerBodySchema>;
