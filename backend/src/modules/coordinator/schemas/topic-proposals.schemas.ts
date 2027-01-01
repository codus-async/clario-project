import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  TopicProposalStatus,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-20 topic proposal request-boundary schemas (REST Module C/D, Slice 4
 * Step 4). Shape only: presence, type, length and unknown-field
 * rejection — a client can never smuggle `institution_id`,
 * `programme_id`, `academic_session_id` or `project_id` into a body
 * (tenant from session, project from path, scope from appointment,
 * BR-01/BR-03). Academic invariants (BR-08 submitter authority, one
 * active proposal, decision state machine) stay in the service layer
 * under the per-institution lifecycle lock. Wire fields are snake_case
 * mirrors of the shared DTOs in `shared/src/schemas/coordinator-projects.ts`.
 */

const SEARCH_MAX = 120;

const keywordsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "keywords entries must not be empty.")
      .max(50, "keywords entries must be at most 50 characters."),
  )
  .max(20, "keywords must contain at most 20 entries.");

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
 * `POST /projects/{project_id}/topic-proposals` (FR-063): title 10–300,
 * problem statement 50–3,000, objectives 20–2,000, methodology required,
 * keywords optional. `parent_proposal_id` links a revision to the
 * rejected proposal (FR-067); when omitted after a rejection the service
 * links the latest rejected proposal.
 */
export const submitTopicProposalBodySchema = z.strictObject({
  parent_proposal_id: z.uuid().optional(),
  proposed_title: z
    .string()
    .trim()
    .min(10, "proposed_title must be at least 10 characters.")
    .max(300, "proposed_title must be at most 300 characters."),
  problem_statement: z
    .string()
    .trim()
    .min(50, "problem_statement must be at least 50 characters.")
    .max(3000, "problem_statement must be at most 3000 characters."),
  objectives: z
    .string()
    .trim()
    .min(20, "objectives must be at least 20 characters.")
    .max(2000, "objectives must be at most 2000 characters."),
  methodology: z.string().trim().min(1, "methodology is required."),
  keywords: keywordsSchema.optional(),
});
export type SubmitTopicProposalBody = z.infer<
  typeof submitTopicProposalBodySchema
>;

/** `GET /projects/{project_id}/topic-proposals` history pagination. */
export const listTopicProposalsQuerySchema = z.strictObject({
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type ListTopicProposalsQuery = z.infer<
  typeof listTopicProposalsQuerySchema
>;

/** `{project_id}` + `{proposal_id}` for decision/alternative routes. */
export const topicProposalParamsSchema = z.strictObject({
  project_id: z.uuid(),
  proposal_id: z.uuid(),
});
export type TopicProposalParams = z.infer<typeof topicProposalParamsSchema>;

/**
 * `POST .../topic-proposals/{proposal_id}/decision` (FR-066): APPROVE,
 * REJECT (feedback 20–2,000 mandatory, AC-F20-03) or SUGGEST_ALTERNATIVE
 * (alternative title/description/rationale mandatory). Assigned
 * supervisor only — enforced in the service (BR-26).
 */
export const topicDecisionBodySchema = z
  .strictObject({
    decision: z.enum(["APPROVE", "REJECT", "SUGGEST_ALTERNATIVE"]),
    supervisor_feedback: z
      .string()
      .trim()
      .min(20, "supervisor_feedback must be at least 20 characters.")
      .max(2000, "supervisor_feedback must be at most 2000 characters.")
      .optional(),
    alternative_topic_title: z
      .string()
      .trim()
      .min(10, "alternative_topic_title must be at least 10 characters.")
      .max(300, "alternative_topic_title must be at most 300 characters.")
      .optional(),
    alternative_topic_description: z
      .string()
      .trim()
      .min(1, "alternative_topic_description is required.")
      .optional(),
    alternative_topic_rationale: z
      .string()
      .trim()
      .min(1, "alternative_topic_rationale is required.")
      .optional(),
  })
  .superRefine((value, ctx) => {
    if (
      (value.decision === "REJECT" ||
        value.decision === "SUGGEST_ALTERNATIVE") &&
      value.supervisor_feedback === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["supervisor_feedback"],
        message:
          "supervisor_feedback is required when rejecting a topic proposal (AC-F20-03) or suggesting an alternative (a declined alternative becomes REJECTED, which requires feedback).",
      });
    }
    if (value.decision === "SUGGEST_ALTERNATIVE") {
      for (const field of [
        "alternative_topic_title",
        "alternative_topic_description",
        "alternative_topic_rationale",
      ] as const) {
        if (value[field] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `${field} is required when suggesting an alternative topic.`,
          });
        }
      }
    }
  });
export type TopicDecisionBody = z.infer<typeof topicDecisionBodySchema>;

/**
 * `POST .../topic-proposals/{proposal_id}/alternative-response`
 * (FR-068, OD-02 decision 8): ACCEPT carries the full revised proposal
 * fields for final supervisor sign-off (title defaults to the
 * alternative title); DECLINE carries none and rejects the proposal
 * awaiting revision.
 */
export const topicAlternativeResponseBodySchema = z
  .strictObject({
    response: z.enum(["ACCEPT", "DECLINE"]),
    proposed_title: z
      .string()
      .trim()
      .min(10, "proposed_title must be at least 10 characters.")
      .max(300, "proposed_title must be at most 300 characters.")
      .optional(),
    problem_statement: z
      .string()
      .trim()
      .min(50, "problem_statement must be at least 50 characters.")
      .max(3000, "problem_statement must be at most 3000 characters.")
      .optional(),
    objectives: z
      .string()
      .trim()
      .min(20, "objectives must be at least 20 characters.")
      .max(2000, "objectives must be at most 2000 characters.")
      .optional(),
    methodology: z.string().trim().min(1, "methodology is required.").optional(),
    keywords: keywordsSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.response === "ACCEPT") {
      for (const field of [
        "problem_statement",
        "objectives",
        "methodology",
      ] as const) {
        if (value[field] === undefined) {
          ctx.addIssue({
            code: "custom",
            path: [field],
            message: `${field} is required when accepting an alternative topic; the revised proposal needs final supervisor sign-off.`,
          });
        }
      }
    }
  });
export type TopicAlternativeResponseBody = z.infer<
  typeof topicAlternativeResponseBodySchema
>;

/**
 * FR-069 monitoring vocabulary: canonical proposal statuses plus the
 * `NO_TOPIC_PROPOSED` pseudo-status for scope projects with no proposal
 * yet. Display labels are mapped by the client, never stored.
 */
export const TOPIC_MONITORING_STATUSES = [
  "NO_TOPIC_PROPOSED",
  ...Object.values(TopicProposalStatus),
] as const;
export type TopicMonitoringStatus = (typeof TOPIC_MONITORING_STATUSES)[number];

/**
 * `GET /coordinator/topic-proposals` (FR-069): the appointment scope's
 * projects with derived topic status, searchable by group code, student
 * name or matriculation number. Read-only (BR-26).
 */
export const listCoordinatorTopicProposalsQuerySchema = z.strictObject({
  topic_status: z.enum(TOPIC_MONITORING_STATUSES).optional(),
  search: z.string().trim().min(1).max(SEARCH_MAX).optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type ListCoordinatorTopicProposalsQuery = z.infer<
  typeof listCoordinatorTopicProposalsQuerySchema
>;
