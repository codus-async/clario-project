import { z } from "zod";

/**
 * F-32/F-35/F-43 submission boundary schemas (Slice 5 Step 3).
 * Multipart text fields only — the file part is validated by the Step 0
 * pipeline; scope (programme/session/tenant) is never accepted from the
 * client (BR-03), so unknown fields are rejected outright.
 */

export const projectMilestoneParamsSchema = z
  .object({
    project_id: z.uuid(),
    milestone_id: z.uuid(),
  })
  .strict();
export type ProjectMilestoneParams = z.infer<
  typeof projectMilestoneParamsSchema
>;

const optionalTrimmedText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) =>
      value === undefined || value === "" ? undefined : value,
    );

export const submitSubmissionBodySchema = z
  .object({
    /** Optional submission notes (FR-102). */
    submission_notes: optionalTrimmedText(2000),
    /**
     * "Revision Summary / Changes Made" (FR-116): optional on the wire
     * for a first submission, required by the service on resubmission.
     */
    revision_summary: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .transform((value) =>
        value === undefined || value === "" ? undefined : value,
      )
      .refine(
        (value) => value === undefined || value.length >= 10,
        "Revision summary must be at least 10 characters.",
      ),
  })
  .strict();
export type SubmitSubmissionBody = z.infer<
  typeof submitSubmissionBodySchema
>;

/** Chronological version history (FR-118), cursor = last version number. */
export const listSubmissionVersionsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.coerce.number().int().positive().optional(),
  })
  .strict();
export type ListSubmissionVersionsQuery = z.infer<
  typeof listSubmissionVersionsQuerySchema
>;
