import {
  MilestoneType,
  allowedFileExtensionSchema,
  milestoneTypeSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-29/F-30 milestone-configuration request-boundary schemas (REST
 * Module C, Slice 5 Step 1). Shape only — scope (programme/session)
 * comes from the coordinator appointment, never the body (BR-03), so
 * strict objects reject smuggled scope fields. Sequence position,
 * final-milestone placement, deadline chronology/session bounds
 * (FR-095), title uniqueness and state materialisation stay in the
 * service under the lifecycle lock.
 *
 * Deadlines are accepted as ISO 8601 instants with an explicit offset
 * (the client enters them in the institution timezone, FR-094) and
 * stored UTC (AGENTS.md §3.2); responses carry the institution
 * timezone label alongside every deadline.
 */

export const MILESTONE_TITLE_MAX = 150;
export const MILESTONE_DESCRIPTION_MAX = 10_000;
export const PROGRAMME_GUIDELINES_MAX = 50_000;
/** Sanity cap on configured milestones per Programme+Session. */
export const MILESTONES_MAX_PER_SCOPE = 50;

const titleSchema = z.string().trim().min(1).max(MILESTONE_TITLE_MAX);
const descriptionSchema = z
  .string()
  .trim()
  .min(1)
  .max(MILESTONE_DESCRIPTION_MAX);
const permittedExtensionsSchema = z
  .array(allowedFileExtensionSchema)
  .min(1, "permitted_extensions must contain at least one extension.")
  .superRefine((value, ctx) => {
    if (new Set(value).size !== value.length) {
      ctx.addIssue({
        code: "custom",
        message: "permitted_extensions must not contain duplicates.",
      });
    }
  });
const deadlineSchema = z.iso.datetime({ offset: true });

/**
 * `POST /coordinator/milestones` (FR-089/FR-093): appends the next
 * milestone in sequence. `sequence_number` is optional; when supplied
 * it must be the next append position (reordering is the dedicated
 * order endpoint, FR-091) so sequences are always 1..N with no gaps.
 */
export const createMilestoneBodySchema = z.strictObject({
  title: titleSchema,
  description_and_requirements: descriptionSchema,
  milestone_type: milestoneTypeSchema.default(MilestoneType.INTERIM),
  permitted_extensions: permittedExtensionsSchema.optional(),
  deadline_utc: deadlineSchema,
  sequence_number: z.number().int().positive().optional(),
});
export type CreateMilestoneBody = z.infer<typeof createMilestoneBodySchema>;

/**
 * `PATCH /coordinator/milestones/{milestone_id}` (FR-091/FR-093): edit
 * title, description/requirements, permitted formats, type or deadline
 * in place. At least one field is required; an unchanged patch is a
 * service-level no-op (no audit, no notification).
 */
export const updateMilestoneBodySchema = z
  .strictObject({
    title: titleSchema.optional(),
    description_and_requirements: descriptionSchema.optional(),
    milestone_type: milestoneTypeSchema.optional(),
    permitted_extensions: permittedExtensionsSchema.optional(),
    deadline_utc: deadlineSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "At least one milestone field must be supplied.",
      });
    }
  });
export type UpdateMilestoneBody = z.infer<typeof updateMilestoneBodySchema>;

export const milestoneIdParamsSchema = z.strictObject({
  milestone_id: z.uuid(),
});
export type MilestoneIdParams = z.infer<typeof milestoneIdParamsSchema>;

/**
 * `PUT /coordinator/milestones/order` (FR-091): full replacement of the
 * sequence order. The service requires an exact permutation of the
 * scope's milestones, blocks reordering once any submission exists in
 * the scope, keeps FINAL_SUBMISSION last, and re-validates deadline
 * chronology against the new order (FR-095).
 */
export const reorderMilestonesBodySchema = z
  .strictObject({
    milestone_ids: z
      .array(z.uuid())
      .min(1)
      .max(MILESTONES_MAX_PER_SCOPE),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.milestone_ids).size !== value.milestone_ids.length) {
      ctx.addIssue({
        code: "custom",
        path: ["milestone_ids"],
        message: "milestone_ids must not contain duplicates.",
      });
    }
  });
export type ReorderMilestonesBody = z.infer<
  typeof reorderMilestonesBodySchema
>;

/**
 * `PUT /coordinator/programme-guidelines` (FR-087): publish programme
 * project requirements/guidelines. The column is programme-level
 * (decision 8 — per-session guidelines deferred), so every session of
 * the programme sees the same text. `null` (or blank) clears it.
 */
export const updateProgrammeGuidelinesBodySchema = z.strictObject({
  project_guidelines_markdown: z
    .string()
    .max(PROGRAMME_GUIDELINES_MAX)
    .nullable(),
});
export type UpdateProgrammeGuidelinesBody = z.infer<
  typeof updateProgrammeGuidelinesBodySchema
>;
