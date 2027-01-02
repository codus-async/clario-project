import {
  assessmentReadinessStatusSchema,
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  examinerProjectLifecycleStatusSchema,
  examinerProjectTypeSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-57/F-58 boundary schemas (Slice 6 Step 6). Strict objects:
 * scope comes from the coordinator appointment only (BR-03), so
 * smuggled institution/programme/session fields are rejected.
 * Bottleneck filters mirror progress monitoring (AC-F31-02):
 * incomplete examiner/supervisor, supervisor overdue against the
 * structure due date, readiness status (FR-201).
 */

const limitSchema = z.coerce
  .number()
  .int("limit must be an integer.")
  .min(1, "limit must be at least 1.")
  .max(
    CURSOR_PAGINATION_MAX_LIMIT,
    `limit must be at most ${String(CURSOR_PAGINATION_MAX_LIMIT)}.`,
  )
  .default(CURSOR_PAGINATION_DEFAULT_LIMIT);

const booleanQuerySchema = z
  .enum(["true", "false"])
  .transform((value) => value === "true");

/** `GET /coordinator/assessments/monitoring` (FR-199/FR-201). */
export const assessmentMonitoringQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(120).optional(),
  readiness_status: assessmentReadinessStatusSchema.optional(),
  incomplete_examiner: booleanQuerySchema.optional(),
  incomplete_supervisor: booleanQuerySchema.optional(),
  overdue: booleanQuerySchema.optional(),
  project_type: examinerProjectTypeSchema.optional(),
  lifecycle_status: examinerProjectLifecycleStatusSchema.optional(),
  supervisor_user_id: z.uuid().optional(),
  /** Projects where this examiner is appointed and still pending. */
  pending_examiner_user_id: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type AssessmentMonitoringQuery = z.infer<
  typeof assessmentMonitoringQuerySchema
>;

/** `POST /coordinator/projects/{id}/consolidate` refresh (FR-202). */
export const consolidateProjectBodySchema = z.strictObject({});
export type ConsolidateProjectBody = z.infer<
  typeof consolidateProjectBodySchema
>;

/** `POST /coordinator/projects/{id}/assessments/reminder` (FR-201). */
export const assessmentReminderBodySchema = z.strictObject({
  recipient_type: z.enum(["EXAMINER", "SUPERVISOR"]),
  recipient_user_id: z.uuid(),
});
export type AssessmentReminderBody = z.infer<
  typeof assessmentReminderBodySchema
>;
