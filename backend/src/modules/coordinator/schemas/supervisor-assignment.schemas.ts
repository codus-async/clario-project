import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-24 supervisor-assignment request-boundary schemas (REST Module C,
 * Slice 4 Step 5). Shape only: presence, type, bounds and unknown-field
 * rejection — a client can never smuggle `institution_id`,
 * `programme_id` or `academic_session_id` into a body (tenant from
 * session, scope from the appointment, BR-01/BR-03). Eligibility
 * (AC-F16-02), the submitted-topic gate (BR-05), scope membership and
 * bulk atomicity stay in the service under the lifecycle lock. Wire
 * fields are snake_case mirrors of the shared DTOs.
 */

const SEARCH_MAX = 120;
/** Mirrors the F-13/F-19 bulk caps; one batch, all-or-nothing. */
export const ASSIGN_SUPERVISOR_MAX_PROJECTS = 1000;

const limitSchema = z.coerce
  .number()
  .int("limit must be an integer.")
  .min(1, "limit must be at least 1.")
  .max(
    CURSOR_PAGINATION_MAX_LIMIT,
    `limit must be at most ${String(CURSOR_PAGINATION_MAX_LIMIT)}.`,
  )
  .default(CURSOR_PAGINATION_DEFAULT_LIMIT);

/**
 * `GET /coordinator/supervisors` (F-24 selector, F-25-lite): assignable
 * supervisors only (AVAILABLE — AC-F16-02), searchable by name, title,
 * department or specialization tag, with derived workload counts.
 */
export const listCoordinatorSupervisorsQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(SEARCH_MAX).optional(),
  primary_department_id: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type ListCoordinatorSupervisorsQuery = z.infer<
  typeof listCoordinatorSupervisorsQuerySchema
>;

/**
 * `POST /coordinator/projects/assign-supervisor` (FR-081/FR-082):
 * single or bulk assignment of one supervisor record to one or more
 * scope projects, all-or-nothing (decision 11). Duplicate project IDs
 * are rejected at the boundary.
 */
export const assignSupervisorBodySchema = z
  .strictObject({
    project_ids: z
      .array(z.uuid())
      .min(1, "project_ids must contain at least one project.")
      .max(
        ASSIGN_SUPERVISOR_MAX_PROJECTS,
        `project_ids must contain at most ${String(ASSIGN_SUPERVISOR_MAX_PROJECTS)} projects.`,
      ),
    supervisor_record_id: z.uuid(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.project_ids).size !== value.project_ids.length) {
      ctx.addIssue({
        code: "custom",
        path: ["project_ids"],
        message: "project_ids must not contain duplicates.",
      });
    }
  });
export type AssignSupervisorBody = z.infer<typeof assignSupervisorBodySchema>;

/**
 * `POST /coordinator/projects/{project_id}/reassign-supervisor`
 * (FR-084/FR-085, Slice 4 Step 6): the new supervisor record plus a
 * mandatory reason of 10–500 chars (approved decision 12; bounds mirror
 * the Step 3 membership justification). Strict object — scope fields
 * (`institution_id`, `programme_id`, `academic_session_id`,
 * `project_id`) are rejected; the project comes from the path and the
 * scope from the appointment (BR-03). Eligibility, same-supervisor,
 * examiner-conflict (FR-162) and results-published gates stay in the
 * service under the lifecycle lock.
 */
export const reassignSupervisorBodySchema = z.strictObject({
  supervisor_record_id: z.uuid(),
  reason: z.string().trim().min(10).max(500),
});
export type ReassignSupervisorBody = z.infer<
  typeof reassignSupervisorBodySchema
>;
