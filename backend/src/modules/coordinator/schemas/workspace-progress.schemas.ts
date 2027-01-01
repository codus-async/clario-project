import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  pendingActionSchema,
  projectLifecycleStatusSchema,
  projectMilestoneStateSchema,
  projectTypeSchema,
  topicStatusOrNoneSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-28/F-31/F-36/F-38 workspace + progress read-model query schemas
 * (Slice 5 Step 2). Strict objects: scope never comes from the client
 * (supervisor = ACTIVE supervision history, coordinator = appointment,
 * BR-03/SEC-12), so smuggled institution/programme/session fields are
 * rejected. Programme/session filters on the supervisor dashboard are
 * narrowing filters over the supervisor's own assigned projects only —
 * they can never widen access.
 */

const SEARCH_MAX = 120;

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

const searchSchema = z.string().trim().min(1).max(SEARCH_MAX).optional();

/**
 * `GET /supervisor/dashboard/projects` (FR-088/FR-100): assigned
 * projects only, filterable by programme/session/milestone
 * stage/pending action/overdue.
 */
export const listSupervisorDashboardProjectsQuerySchema = z.strictObject({
  search: searchSchema,
  programme_id: z.uuid().optional(),
  academic_session_id: z.uuid().optional(),
  project_type: projectTypeSchema.optional(),
  milestone_sequence: z.coerce.number().int().positive().max(50).optional(),
  progress_state: projectMilestoneStateSchema.optional(),
  pending_action: pendingActionSchema.optional(),
  overdue: booleanQuerySchema.optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type ListSupervisorDashboardProjectsQuery = z.infer<
  typeof listSupervisorDashboardProjectsQuerySchema
>;

/**
 * `GET /coordinator/progress-monitoring` (FR-101): programme aggregates
 * + filterable project table. `milestone_id`/`milestone_sequence`
 * combined with `progress_state`/`overdue` is the bottleneck filter
 * (AC-F31-02); without a milestone filter those apply to any milestone.
 */
export const coordinatorProgressMonitoringQuerySchema = z.strictObject({
  search: searchSchema,
  milestone_id: z.uuid().optional(),
  milestone_sequence: z.coerce.number().int().positive().max(50).optional(),
  progress_state: projectMilestoneStateSchema.optional(),
  overdue: booleanQuerySchema.optional(),
  project_type: projectTypeSchema.optional(),
  supervisor_user_id: z.uuid().optional(),
  has_supervisor: booleanQuerySchema.optional(),
  topic_status: topicStatusOrNoneSchema.optional(),
  lifecycle_status: projectLifecycleStatusSchema.optional(),
  pending_action: pendingActionSchema.optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type CoordinatorProgressMonitoringQuery = z.infer<
  typeof coordinatorProgressMonitoringQuerySchema
>;
