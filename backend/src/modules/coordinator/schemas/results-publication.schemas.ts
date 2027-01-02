import { RESULTS_BULK_MAX_PROJECTS } from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-59/F-60 boundary schemas (Slice 6 Step 7). Strict objects:
 * scope comes from the coordinator appointment only (BR-03), so
 * smuggled institution/programme/session fields are rejected.
 * Bulk is all-or-nothing per call (FR-205/FR-209); duplicate ids
 * are a validation error, never silently de-duplicated.
 */
const projectIdsSchema = z
  .array(z.uuid())
  .min(1, "project_ids must contain at least one project.")
  .max(
    RESULTS_BULK_MAX_PROJECTS,
    `project_ids must contain at most ${String(RESULTS_BULK_MAX_PROJECTS)} projects.`,
  )
  .refine((ids) => new Set(ids).size === ids.length, {
    message: "project_ids must not contain duplicates.",
  });

/** `POST /coordinator/projects/approve-results` (FR-204–FR-207). */
export const approveResultsBodySchema = z.strictObject({
  project_ids: projectIdsSchema,
});
export type ApproveResultsBody = z.infer<typeof approveResultsBodySchema>;

/** `POST /coordinator/projects/publish-results` (FR-208–FR-212). */
export const publishResultsBodySchema = z.strictObject({
  project_ids: projectIdsSchema,
});
export type PublishResultsBody = z.infer<typeof publishResultsBodySchema>;
