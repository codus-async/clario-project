import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-21/F-22/F-23 allocation, group and submitter-authority request-boundary
 * schemas (REST Module C, Slice 4 Step 3). Shape only: presence, type,
 * length and unknown-field rejection — a client can never smuggle
 * `institution_id`, `programme_id` or `academic_session_id` (tenant and
 * coordinator scope come from the session + appointment, BR-01/BR-03).
 * Allocation invariants (FR-071 one active project, BR-07 group minimum,
 * exactly-one submitter per approved decision 6, membership adjustment
 * only before topic approval per OD-01/decision 7) stay in the service
 * layer under the per-institution lifecycle lock. Wire fields are
 * snake_case mirrors of the shared DTOs in
 * `shared/src/schemas/coordinator-projects.ts`; note the REST example
 * payload for group creation uses a `members[]` array of objects — the
 * wire shape here follows the Step 0 shared contract
 * (`member_student_registration_ids` + `designated_submitter_registration_ids`)
 * instead, a documented deviation.
 */

/** `project_groups.group_code` is VARCHAR(100). */
const GROUP_CODE_MAX = 100;
const SEARCH_MAX = 120;
/** Membership-adjustment justification bounds (FR-077; decision 7). */
const JUSTIFICATION_MIN = 10;
const JUSTIFICATION_MAX = 500;

const justificationSchema = z
  .string()
  .trim()
  .min(
    JUSTIFICATION_MIN,
    `justification must be at least ${String(JUSTIFICATION_MIN)} characters.`,
  )
  .max(
    JUSTIFICATION_MAX,
    `justification must be at most ${String(JUSTIFICATION_MAX)} characters.`,
  );

/**
 * `POST /coordinator/allocations/individual` (FR-070): allocate one
 * registered, unallocated cohort student to an INDIVIDUAL project shell.
 */
export const allocateIndividualBodySchema = z.strictObject({
  student_registration_id: z.uuid(),
});
export type AllocateIndividualBody = z.infer<
  typeof allocateIndividualBodySchema
>;

/**
 * `GET /coordinator/groups` (FR-073/FR-076): the appointment scope's
 * groups, searchable by group code, group-code-ordered cursor pagination
 * consistent with the cohort roster.
 */
export const listGroupsQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(SEARCH_MAX).optional(),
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
export type ListGroupsQuery = z.infer<typeof listGroupsQuerySchema>;

/**
 * `POST /coordinator/groups` (FR-074): unique group code per
 * (Programme, Session), at least two unallocated registered members
 * (BR-07, no maximum — approved decision 6) and exactly one designated
 * submitter who must be a member (BR-08, decision 6 narrows FR-074's
 * "at least one").
 */
export const createGroupBodySchema = z
  .strictObject({
    group_code: z
      .string()
      .trim()
      .min(1, "group_code is required.")
      .max(
        GROUP_CODE_MAX,
        `group_code must be at most ${String(GROUP_CODE_MAX)} characters.`,
      ),
    member_student_registration_ids: z
      .array(z.uuid())
      .min(
        2,
        "member_student_registration_ids must contain at least 2 students for a group project (BR-07).",
      ),
    designated_submitter_registration_ids: z
      .array(z.uuid())
      .length(
        1,
        "designated_submitter_registration_ids must contain exactly one designated submitter.",
      ),
  })
  .superRefine((value, ctx) => {
    const members = new Set(value.member_student_registration_ids);
    if (members.size !== value.member_student_registration_ids.length) {
      ctx.addIssue({
        code: "custom",
        path: ["member_student_registration_ids"],
        message:
          "member_student_registration_ids must not contain duplicates.",
      });
    }
    const submitter = value.designated_submitter_registration_ids[0];
    if (submitter !== undefined && !members.has(submitter)) {
      ctx.addIssue({
        code: "custom",
        path: ["designated_submitter_registration_ids"],
        message: "The designated submitter must be a group member.",
      });
    }
  });
export type CreateGroupBody = z.infer<typeof createGroupBodySchema>;

/** Shared `{group_id}` path parameter for the per-group endpoints. */
export const groupIdParamsSchema = z.strictObject({
  group_id: z.uuid(),
});
export type GroupIdParams = z.infer<typeof groupIdParamsSchema>;

/** `{group_id}` + `{registration_id}` for member adjustment endpoints. */
export const groupMemberParamsSchema = z.strictObject({
  group_id: z.uuid(),
  registration_id: z.uuid(),
});
export type GroupMemberParams = z.infer<typeof groupMemberParamsSchema>;

/** `{project_id}` for the per-project group roster (FR-076). */
export const projectIdParamsSchema = z.strictObject({
  project_id: z.uuid(),
});
export type ProjectIdParams = z.infer<typeof projectIdParamsSchema>;

/**
 * `PUT /coordinator/groups/{group_id}/submitter` (FR-078): full-set
 * replacement holding exactly one designated submitter (decision 6),
 * transferred atomically with immediate effect. An empty set is rejected
 * here (AC-F23-03); membership of the named student is a service rule.
 */
export const updateGroupSubmitterBodySchema = z.strictObject({
  designated_submitter_registration_ids: z
    .array(z.uuid())
    .length(
      1,
      "designated_submitter_registration_ids must contain exactly one designated submitter; a group must retain a submitter (AC-F23-03).",
    ),
});
export type UpdateGroupSubmitterBody = z.infer<
  typeof updateGroupSubmitterBodySchema
>;

/**
 * `POST /coordinator/groups/{group_id}/members` (FR-077, OD-01):
 * Coordinator adds one unallocated registered student before topic
 * approval, with a mandatory audit justification. REST specifies no
 * membership-adjustment endpoint — documented deviation (decision 7).
 */
export const addGroupMemberBodySchema = z.strictObject({
  student_registration_id: z.uuid(),
  justification: justificationSchema,
});
export type AddGroupMemberBody = z.infer<typeof addGroupMemberBodySchema>;

/**
 * `POST /coordinator/groups/{group_id}/members/{registration_id}/remove`
 * (FR-077, OD-01): Coordinator removes one member before topic approval.
 * Removing the designated submitter requires naming a replacement from
 * the remaining active members (exactly-one submitter, decision 6).
 */
export const removeGroupMemberBodySchema = z.strictObject({
  justification: justificationSchema,
  replacement_submitter_registration_id: z.uuid().optional(),
});
export type RemoveGroupMemberBody = z.infer<
  typeof removeGroupMemberBodySchema
>;

/**
 * `POST /coordinator/groups/{group_id}/members/{registration_id}/transfer`
 * (FR-077, OD-01): Coordinator moves one member to another group in the
 * same appointment scope before either group's topic approval. The
 * transferred student joins the target as a non-submitter; transferring
 * the source submitter requires a replacement in the source group.
 */
export const transferGroupMemberBodySchema = z.strictObject({
  target_group_id: z.uuid(),
  justification: justificationSchema,
  replacement_submitter_registration_id: z.uuid().optional(),
});
export type TransferGroupMemberBody = z.infer<
  typeof transferGroupMemberBodySchema
>;
