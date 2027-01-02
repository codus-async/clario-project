import {
  EXTENSION_COMMENTS_MAX_LENGTH,
  EXTENSION_COMMENTS_MIN_LENGTH,
  EXTENSION_REASON_MAX_LENGTH,
  EXTENSION_REASON_MIN_LENGTH,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-42 deadline extension boundary schemas (Slice 5 Step 6).
 * Multipart text fields for the request (optional evidence file);
 * JSON for recommendation/decision. Scope (programme/session/tenant)
 * is never accepted from the client (BR-03) — the project id in the
 * path, or the coordinator appointment, resolves it. Deadlines are
 * offset-bearing instants (institution timezone on the client),
 * stored UTC (FR-140, AGENTS.md §3.2).
 */

export const projectParamsSchema = z
  .object({ project_id: z.uuid() })
  .strict();
export type ProjectParams = z.infer<typeof projectParamsSchema>;

export const projectExtensionParamsSchema = z
  .object({ project_id: z.uuid(), extension_id: z.uuid() })
  .strict();
export type ProjectExtensionParams = z.infer<
  typeof projectExtensionParamsSchema
>;

export const coordinatorExtensionParamsSchema = z
  .object({ extension_id: z.uuid() })
  .strict();
export type CoordinatorExtensionParams = z.infer<
  typeof coordinatorExtensionParamsSchema
>;

const deadlineSchema = z.iso.datetime({ offset: true });

export const createExtensionBodySchema = z
  .object({
    milestone_id: z.uuid(),
    requested_new_deadline_utc: deadlineSchema,
    student_reason: z
      .string()
      .trim()
      .min(EXTENSION_REASON_MIN_LENGTH)
      .max(EXTENSION_REASON_MAX_LENGTH),
  })
  .strict();
export type CreateExtensionBody = z.infer<typeof createExtensionBodySchema>;

export const supervisorRecommendationBodySchema = z
  .object({
    recommendation: z.enum(["RECOMMEND", "DECLINE"]),
    recommended_deadline_utc: deadlineSchema.optional(),
    supervisor_comments: z
      .string()
      .trim()
      .min(EXTENSION_COMMENTS_MIN_LENGTH)
      .max(EXTENSION_COMMENTS_MAX_LENGTH),
  })
  .strict()
  .refine(
    (value) =>
      value.recommendation === "RECOMMEND" ||
      value.recommended_deadline_utc === undefined,
    {
      message: "A declined recommendation cannot carry an adjusted deadline.",
      path: ["recommended_deadline_utc"],
    },
  );
export type SupervisorRecommendationBody = z.infer<
  typeof supervisorRecommendationBodySchema
>;

export const coordinatorDecisionBodySchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    approved_extended_deadline_utc: deadlineSchema.optional(),
    coordinator_comments: z
      .string()
      .trim()
      .min(EXTENSION_COMMENTS_MIN_LENGTH)
      .max(EXTENSION_COMMENTS_MAX_LENGTH),
  })
  .strict()
  .refine(
    (value) =>
      value.decision === "APPROVE" ||
      value.approved_extended_deadline_utc === undefined,
    {
      message: "A rejection cannot carry an approved deadline.",
      path: ["approved_extended_deadline_utc"],
    },
  );
export type CoordinatorDecisionBody = z.infer<
  typeof coordinatorDecisionBodySchema
>;

export const listExtensionsQuerySchema = z
  .object({
    status: z
      .enum([
        "PENDING_SUPERVISOR_RECOMMENDATION",
        "RECOMMENDED_PENDING_COORDINATOR",
        "DECLINED_BY_SUPERVISOR",
        "APPROVED",
        "REJECTED_BY_COORDINATOR",
        "OPEN",
        "ALL",
      ])
      .default("ALL"),
    milestone_id: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.coerce.number().int().nonnegative().optional(),
  })
  .strict();
export type ListExtensionsQuery = z.infer<typeof listExtensionsQuerySchema>;

export const listCoordinatorExtensionsQuerySchema = z
  .object({
    status: z
      .enum([
        "PENDING_SUPERVISOR_RECOMMENDATION",
        "RECOMMENDED_PENDING_COORDINATOR",
        "DECLINED_BY_SUPERVISOR",
        "APPROVED",
        "REJECTED_BY_COORDINATOR",
        "OPEN",
        "ALL",
      ])
      .default("RECOMMENDED_PENDING_COORDINATOR"),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.coerce.number().int().nonnegative().optional(),
  })
  .strict();
export type ListCoordinatorExtensionsQuery = z.infer<
  typeof listCoordinatorExtensionsQuerySchema
>;
