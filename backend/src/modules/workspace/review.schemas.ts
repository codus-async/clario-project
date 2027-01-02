import {
  DISCUSSION_BODY_MAX_LENGTH,
  DiscussionEntryType,
  REVIEW_FEEDBACK_MIN_LENGTH,
  submissionReviewDecisionSchema,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-33/F-34 review/discussion boundary schemas (Slice 5 Step 4).
 * Scope (programme/session/tenant) is never accepted from the client
 * (BR-03); unknown fields are rejected outright. Bodies arrive as JSON
 * or as multipart text fields when an annotated attachment is present.
 */

export const projectSubmissionParamsSchema = z
  .object({
    project_id: z.uuid(),
    version_id: z.uuid(),
  })
  .strict();
export type ProjectSubmissionParams = z.infer<
  typeof projectSubmissionParamsSchema
>;

const optionalFeedback = z
  .string()
  .trim()
  .max(DISCUSSION_BODY_MAX_LENGTH)
  .optional()
  .transform((value) =>
    value === undefined || value === "" ? undefined : value,
  );

/**
 * Review decision (FR-109): feedback is mandatory and substantive on
 * REVISIONS_REQUESTED/REJECTED (AC-F33-03), optional on APPROVED.
 */
export const reviewSubmissionBodySchema = z
  .object({
    decision: submissionReviewDecisionSchema,
    feedback: optionalFeedback,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.decision !== "APPROVED" &&
      (value.feedback === undefined ||
        value.feedback.length < REVIEW_FEEDBACK_MIN_LENGTH)
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["feedback"],
        message: `Feedback of at least ${String(REVIEW_FEEDBACK_MIN_LENGTH)} characters is required when requesting revisions or rejecting.`,
      });
    }
  });
export type ReviewSubmissionBody = z.infer<typeof reviewSubmissionBodySchema>;

/**
 * Version-bound discussion post (FR-112/BR-27). `entry_type` defaults
 * to DISCUSSION_COMMENT; FORMAL_REVIEW_FEEDBACK is supervisor-only and
 * enforced by the service, never trusted from the wire alone.
 */
export const postDiscussionBodySchema = z
  .object({
    comment_body: z.string().trim().min(1).max(DISCUSSION_BODY_MAX_LENGTH),
    entry_type: z
      .enum(DiscussionEntryType)
      .default(DiscussionEntryType.DISCUSSION_COMMENT),
  })
  .strict();
export type PostDiscussionBody = z.infer<typeof postDiscussionBodySchema>;

/** Chronological thread (FR-115), cursor = last entry id. */
export const listDiscussionsQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.uuid().optional(),
  })
  .strict();
export type ListDiscussionsQuery = z.infer<typeof listDiscussionsQuerySchema>;
