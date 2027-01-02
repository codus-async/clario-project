import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  examinerAssessmentStatusSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-50 examiner material access boundary schemas (Slice 6 Step 3,
 * FR-169). Strict objects: tenant/examiner scope never comes from
 * the client (session + ACTIVE appointment only, SEC-13), so
 * smuggled institution/examiner fields are rejected. Programme and
 * session filters only narrow the examiner's own assigned list.
 */

const defenceDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "defence_date must be YYYY-MM-DD.")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00.000Z`);
    return (
      !Number.isNaN(parsed.getTime()) &&
      parsed.toISOString().slice(0, 10) === value
    );
  }, "defence_date must be a real calendar date.");

/** `GET /examiner/projects` (FR-169 filters). */
export const listExaminerProjectsQuerySchema = z.strictObject({
  programme_id: z.uuid().optional(),
  academic_session_id: z.uuid().optional(),
  defence_date: defenceDateSchema.optional(),
  assessment_status: examinerAssessmentStatusSchema.optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce
    .number()
    .int("limit must be an integer.")
    .min(1, "limit must be at least 1.")
    .max(
      CURSOR_PAGINATION_MAX_LIMIT,
      `limit must be at most ${String(CURSOR_PAGINATION_MAX_LIMIT)}.`,
    )
    .default(CURSOR_PAGINATION_DEFAULT_LIMIT),
});
export type ListExaminerProjectsQuery = z.infer<
  typeof listExaminerProjectsQuerySchema
>;

/** `GET /examiner/projects/{project_id}/package` (FR-170). */
export const examinerProjectParamsSchema = z.strictObject({
  project_id: z.uuid(),
});
export type ExaminerProjectParams = z.infer<
  typeof examinerProjectParamsSchema
>;
