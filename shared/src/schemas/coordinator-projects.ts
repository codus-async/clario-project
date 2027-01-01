import { z } from "zod";

import {
  academicEntityStatusSchema,
  projectArrangementSchema,
  projectLifecycleStatusSchema,
  projectTypeSchema,
  studentCohortStatusSchema,
  supervisorEligibilityStatusSchema,
  topicProposalStatusSchema,
  userAccountStatusSchema,
} from "./domain-enums.js";
import {
  bulkUserImportCapacitySchema,
  bulkUserImportRowErrorSchema,
} from "./institution-users.js";
import { cursorPaginationMetaSchema } from "./pagination.js";
import { isoDateTimeUtcSchema } from "./scalars.js";

/**
 * Slice 4 shared DTO schemas (Modules C/D, F-19–F-24 + F-27): cohort
 * registration, topic proposals, allocation/groups and supervisor
 * assignment. CamelCase DTOs mirror the reference contracts in
 * `enums/contracts.ts`; the HTTP wire format stays snake_case, serialised
 * by the backend coordinator module. Registered in Step 0 ahead of the
 * endpoints (Steps 1–6) so every step validates against one contract.
 *
 * Approved Slice 4 defaults recorded here: allocate-first ordering
 * (project shell → topic → supervisor, decision 1); exactly one designated
 * group submitter, transferred atomically (decision 6 — narrows the
 * reference DTO's "minimum 1"); one active topic proposal at a time with a
 * revision chain (decision 9 — narrows FR-063's "one or more"); alternative
 * topic acceptance produces a revised proposal for final supervisor
 * sign-off, never auto-approval (decision 8); bulk supervisor assignment
 * is all-or-nothing (decision 11); reassignment reason 10–500 chars
 * (decision 12). FR-053 permitted supervision programmes and F-26 workload
 * limits have no fields here — deferred (decisions 2–3).
 */

const uuidSchema = z.uuid();

/** One cohort registration: a student in one (Programme, Session) (FR-059). */
export const studentCohortRegistrationDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
  studentUserId: uuidSchema,
  fullName: z.string(),
  email: z.string(),
  matriculationNumber: z.string(),
  cohortStatus: studentCohortStatusSchema,
  arrangementType: projectArrangementSchema,
  projectId: uuidSchema.nullable(),
  groupId: uuidSchema.nullable(),
  groupCode: z.string().nullable(),
  isDesignatedSubmitter: z.boolean(),
  assignedSupervisorName: z.string().nullable(),
  /**
   * FR-055 flag: current eligibility of the assigned supervisor, so the
   * coordinator can spot UNAVAILABLE_ON_LEAVE/INACTIVE assignments and
   * trigger F-27. Null when no supervisor is assigned.
   */
  assignedSupervisorEligibilityStatus:
    supervisorEligibilityStatusSchema.nullable(),
});
export type StudentCohortRegistrationDtoInput = z.infer<
  typeof studentCohortRegistrationDtoSchema
>;

export const studentCohortRegistrationListDtoSchema = z.object({
  items: z.array(studentCohortRegistrationDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type StudentCohortRegistrationListDtoInput = z.infer<
  typeof studentCohortRegistrationListDtoSchema
>;

/**
 * F-19 bulk cohort CSV import (Slice 4 Step 2), mirroring the settled F-13
 * bulk contract: UTF-8, header row required, columns in any order, atomic
 * all-or-nothing with a dry-run preview and a per-row error report that
 * never echoes cell values. Required columns are `full_name`, `email`,
 * `matriculation_number`, `is_under_18`; optional columns are
 * `guardian_name`, `guardian_email`, `guardian_consent_status` (record-only,
 * OD-22). Programme/session/tenant columns are rejected explicitly — scope
 * comes from the coordinator's appointment (BR-03). A row matching an
 * existing STUDENT user by email + matriculation number registers that user
 * (no capacity consumed); any other row creates a new INVITED student under
 * the capacity gate. `is_under_18` accepts true/false/yes/no/1/0.
 */
export const BULK_COHORT_IMPORT_MAX_ROWS = 1000;
/** 2 MiB, identical to the F-13 bulk cap. */
export const BULK_COHORT_IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const BULK_COHORT_IMPORT_REQUIRED_COLUMNS = [
  "full_name",
  "email",
  "matriculation_number",
  "is_under_18",
] as const;
export const BULK_COHORT_IMPORT_OPTIONAL_COLUMNS = [
  "guardian_name",
  "guardian_email",
  "guardian_consent_status",
] as const;

/**
 * Validation preview (dry-run) and atomic import result for the bulk cohort
 * import. `existingStudentRows` / `newStudentRows` classify the rows that
 * passed validation; `capacity.requestedUsers` counts only the new users
 * the batch would create. The report never echoes submitted cell values.
 */
export const bulkCohortImportReportDtoSchema = z.object({
  dryRun: z.boolean(),
  valid: z.boolean(),
  totalRows: z.number().int().nonnegative(),
  validRows: z.number().int().nonnegative(),
  errorRows: z.number().int().nonnegative(),
  errors: z.array(bulkUserImportRowErrorSchema),
  capacity: bulkUserImportCapacitySchema,
  existingStudentRows: z.number().int().nonnegative(),
  newStudentRows: z.number().int().nonnegative(),
  importId: uuidSchema.nullable(),
  createdCount: z.number().int().nonnegative(),
  createdRegistrationIds: z.array(uuidSchema),
  createdUserIds: z.array(uuidSchema),
});
export type BulkCohortImportReportDtoInput = z.infer<
  typeof bulkCohortImportReportDtoSchema
>;

/**
 * `POST /projects/{project_id}/topic-proposals` (FR-063). Field length
 * rules from the F-20 spec detail: title 10–300, problem statement/abstract
 * 50–3,000, objectives 20–2,000, methodology required, keywords optional.
 * `parentProposalId` links a revision to the rejected proposal (FR-067).
 */
export const submitTopicProposalRequestDtoSchema = z.object({
  parentProposalId: uuidSchema.optional(),
  proposedTitle: z.string().trim().min(10).max(300),
  problemStatement: z.string().trim().min(50).max(3000),
  objectives: z.string().trim().min(20).max(2000),
  methodology: z.string().trim().min(1),
  keywords: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
});
export type SubmitTopicProposalRequestDtoInput = z.infer<
  typeof submitTopicProposalRequestDtoSchema
>;

/** One topic proposal iteration with its review outcome (FR-063–FR-068). */
export const topicProposalDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  iterationNumber: z.number().int().positive(),
  parentProposalId: uuidSchema.nullable(),
  proposedTitle: z.string(),
  problemStatement: z.string(),
  objectives: z.string(),
  methodology: z.string(),
  keywords: z.array(z.string()),
  submittedByUserId: uuidSchema,
  submittedByFullName: z.string(),
  submittedAtUtc: isoDateTimeUtcSchema,
  status: topicProposalStatusSchema,
  reviewedBySupervisorId: uuidSchema.nullable(),
  reviewedAtUtc: isoDateTimeUtcSchema.nullable(),
  supervisorFeedback: z.string().nullable(),
  alternativeTopicTitle: z.string().nullable(),
  alternativeTopicDescription: z.string().nullable(),
  alternativeTopicRationale: z.string().nullable(),
  /**
   * Non-blocking exact normalized-title match against another project in
   * the same (Programme, Session) (decision 10). Computed at submission
   * time; history reads report `false`.
   */
  duplicateTitleWarning: z.boolean(),
});
export type TopicProposalDtoInput = z.infer<typeof topicProposalDtoSchema>;

export const topicProposalListDtoSchema = z.object({
  items: z.array(topicProposalDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type TopicProposalListDtoInput = z.infer<
  typeof topicProposalListDtoSchema
>;

/**
 * `POST /projects/{project_id}/topic-proposals/{proposal_id}/decision`
 * (FR-066): APPROVE, REJECT (feedback 20–2,000 mandatory, AC-F20-03) or
 * SUGGEST_ALTERNATIVE (title/description/rationale and feedback
 * mandatory — a declined alternative becomes REJECTED, which the schema
 * requires to carry feedback).
 */
export const supervisorTopicDecisionRequestDtoSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT", "SUGGEST_ALTERNATIVE"]),
    supervisorFeedback: z.string().trim().min(20).max(2000).optional(),
    alternativeTopicTitle: z.string().trim().min(10).max(300).optional(),
    alternativeTopicDescription: z.string().trim().min(1).optional(),
    alternativeTopicRationale: z.string().trim().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (
      (value.decision === "REJECT" ||
        value.decision === "SUGGEST_ALTERNATIVE") &&
      value.supervisorFeedback === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["supervisorFeedback"],
        message:
          "supervisorFeedback is required when rejecting a topic proposal or suggesting an alternative (a declined alternative becomes REJECTED, which requires feedback).",
      });
    }
    if (value.decision === "SUGGEST_ALTERNATIVE") {
      for (const field of [
        "alternativeTopicTitle",
        "alternativeTopicDescription",
        "alternativeTopicRationale",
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
export type SupervisorTopicDecisionRequestDtoInput = z.infer<
  typeof supervisorTopicDecisionRequestDtoSchema
>;

/**
 * `POST .../topic-proposals/{proposal_id}/alternative-response` (FR-068,
 * decision 8): ACCEPT creates a revised proposal for final supervisor
 * sign-off — never auto-approval. The alternative captures only
 * title/description/rationale, so ACCEPT must carry the full revised
 * proposal fields (problem statement, objectives, methodology, optional
 * keywords; the title defaults to the alternative title when omitted).
 * DECLINE rejects the proposal awaiting a revised submission and carries
 * no proposal fields.
 */
export const topicAlternativeResponseRequestDtoSchema = z
  .object({
    response: z.enum(["ACCEPT", "DECLINE"]),
    proposedTitle: z.string().trim().min(10).max(300).optional(),
    problemStatement: z.string().trim().min(50).max(3000).optional(),
    objectives: z.string().trim().min(20).max(2000).optional(),
    methodology: z.string().trim().min(1).optional(),
    keywords: z.array(z.string().trim().min(1).max(50)).max(20).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.response === "ACCEPT") {
      for (const field of [
        "problemStatement",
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
export type TopicAlternativeResponseRequestDtoInput = z.infer<
  typeof topicAlternativeResponseRequestDtoSchema
>;

/**
 * `GET /coordinator/topic-proposals` (FR-069): one scope project with its
 * derived topic status for coordinator monitoring. `topicStatus` is null
 * when no proposal exists yet (the FR-069 "No Topic Proposed" filter);
 * no topic content ever serialises here (BR-26 read-only monitoring).
 */
export const coordinatorTopicMonitoringItemDtoSchema = z.object({
  projectId: uuidSchema,
  projectType: projectTypeSchema,
  lifecycleStatus: projectLifecycleStatusSchema,
  groupId: uuidSchema.nullable(),
  groupCode: z.string().nullable(),
  studentCount: z.number().int().nonnegative(),
  designatedSubmitterFullName: z.string().nullable(),
  designatedSubmitterMatriculationNumber: z.string().nullable(),
  topicStatus: topicProposalStatusSchema.nullable(),
  latestProposalId: uuidSchema.nullable(),
  latestIterationNumber: z.number().int().positive().nullable(),
  latestSubmittedAtUtc: isoDateTimeUtcSchema.nullable(),
  assignedSupervisorName: z.string().nullable(),
  /**
   * FR-055 flag: current eligibility of the assigned supervisor, so the
   * coordinator can spot UNAVAILABLE_ON_LEAVE/INACTIVE assignments and
   * trigger F-27. Null when no supervisor is assigned.
   */
  assignedSupervisorEligibilityStatus:
    supervisorEligibilityStatusSchema.nullable(),
});
export type CoordinatorTopicMonitoringItemDtoInput = z.infer<
  typeof coordinatorTopicMonitoringItemDtoSchema
>;

export const coordinatorTopicMonitoringListDtoSchema = z.object({
  items: z.array(coordinatorTopicMonitoringItemDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type CoordinatorTopicMonitoringListDtoInput = z.infer<
  typeof coordinatorTopicMonitoringListDtoSchema
>;

/**
 * `POST /coordinator/groups` (FR-074): unique group code per
 * (Programme, Session), at least two unallocated registered members, and
 * exactly one designated submitter (decision 6) who must be a member.
 */
export const createProjectGroupRequestDtoSchema = z
  .object({
    groupCode: z.string().trim().min(1).max(100),
    memberStudentRegistrationIds: z.array(uuidSchema).min(2),
    designatedSubmitterRegistrationIds: z.array(uuidSchema).length(1),
  })
  .superRefine((value, ctx) => {
    const members = new Set(value.memberStudentRegistrationIds);
    if (members.size !== value.memberStudentRegistrationIds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["memberStudentRegistrationIds"],
        message: "memberStudentRegistrationIds must not contain duplicates.",
      });
    }
    const submitter = value.designatedSubmitterRegistrationIds[0];
    if (submitter !== undefined && !members.has(submitter)) {
      ctx.addIssue({
        code: "custom",
        path: ["designatedSubmitterRegistrationIds"],
        message: "The designated submitter must be a group member.",
      });
    }
  });
export type CreateProjectGroupRequestDtoInput = z.infer<
  typeof createProjectGroupRequestDtoSchema
>;

/**
 * `PUT /coordinator/groups/{group_id}/submitter` (FR-078): full-set
 * replacement holding exactly one designated submitter (decision 6),
 * transferred atomically with immediate effect.
 */
export const updateGroupSubmitterAuthorityRequestDtoSchema = z.object({
  designatedSubmitterRegistrationIds: z.array(uuidSchema).length(1),
});
export type UpdateGroupSubmitterAuthorityRequestDtoInput = z.infer<
  typeof updateGroupSubmitterAuthorityRequestDtoSchema
>;

/**
 * `POST /coordinator/allocations/individual` (FR-070/FR-071): allocate one
 * registered, unallocated cohort student to an INDIVIDUAL project shell
 * (allocate-first, decision 1). Scope comes from the appointment (BR-03).
 */
export const allocateIndividualProjectRequestDtoSchema = z.object({
  studentRegistrationId: uuidSchema,
});
export type AllocateIndividualProjectRequestDtoInput = z.infer<
  typeof allocateIndividualProjectRequestDtoSchema
>;

/** One allocated project shell (individual allocation result, FR-070). */
export const projectAllocationDtoSchema = z.object({
  projectId: uuidSchema,
  institutionId: uuidSchema,
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
  projectType: projectTypeSchema,
  lifecycleStatus: projectLifecycleStatusSchema,
  studentRegistrationId: uuidSchema,
  arrangementType: projectArrangementSchema,
  cohortStatus: studentCohortStatusSchema,
});
export type ProjectAllocationDtoInput = z.infer<
  typeof projectAllocationDtoSchema
>;

/**
 * One group member on the roster (FR-076): identity plus the designated
 * submitter badge. Visible to members, the assigned supervisor and the
 * coordinator of scope — never IA/PA (F-18).
 */
export const projectGroupMemberDtoSchema = z.object({
  studentRegistrationId: uuidSchema,
  studentUserId: uuidSchema,
  fullName: z.string(),
  email: z.string(),
  matriculationNumber: z.string(),
  studentAccountStatus: userAccountStatusSchema,
  isDesignatedSubmitter: z.boolean(),
  memberStatus: academicEntityStatusSchema,
  joinedAtUtc: isoDateTimeUtcSchema,
});
export type ProjectGroupMemberDtoInput = z.infer<
  typeof projectGroupMemberDtoSchema
>;

/**
 * One project group with its active roster (FR-074–FR-078). Topic status
 * and assigned-supervisor name are derived dashboard fields (FR-073);
 * no topic content ever serialises here.
 */
export const projectGroupDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
  projectId: uuidSchema,
  groupCode: z.string(),
  projectType: projectTypeSchema,
  lifecycleStatus: projectLifecycleStatusSchema,
  memberCount: z.number().int().nonnegative(),
  designatedSubmitterRegistrationId: uuidSchema.nullable(),
  topicStatus: topicProposalStatusSchema.nullable(),
  assignedSupervisorName: z.string().nullable(),
  /**
   * FR-055 flag: current eligibility of the assigned supervisor, so the
   * coordinator can spot UNAVAILABLE_ON_LEAVE/INACTIVE assignments and
   * trigger F-27. Null when no supervisor is assigned.
   */
  assignedSupervisorEligibilityStatus:
    supervisorEligibilityStatusSchema.nullable(),
  members: z.array(projectGroupMemberDtoSchema),
  createdAtUtc: isoDateTimeUtcSchema,
  updatedAtUtc: isoDateTimeUtcSchema,
});
export type ProjectGroupDtoInput = z.infer<typeof projectGroupDtoSchema>;

export const projectGroupListDtoSchema = z.object({
  items: z.array(projectGroupDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type ProjectGroupListDtoInput = z.infer<
  typeof projectGroupListDtoSchema
>;

/**
 * Membership adjustment (FR-077, OD-01, decision 7): audited Coordinator
 * add/remove/transfer only before topic approval, mandatory justification
 * (10–500 chars, mirroring the reassignment-reason bounds), never
 * student-initiated. Removing or transferring the designated submitter
 * requires naming a replacement from the remaining active members, so the
 * group always retains exactly one submitter (decision 6, AC-F23-03).
 */
const membershipJustificationSchema = z.string().trim().min(10).max(500);

export const addGroupMemberRequestDtoSchema = z.object({
  studentRegistrationId: uuidSchema,
  justification: membershipJustificationSchema,
});
export type AddGroupMemberRequestDtoInput = z.infer<
  typeof addGroupMemberRequestDtoSchema
>;

export const removeGroupMemberRequestDtoSchema = z.object({
  justification: membershipJustificationSchema,
  replacementSubmitterRegistrationId: uuidSchema.optional(),
});
export type RemoveGroupMemberRequestDtoInput = z.infer<
  typeof removeGroupMemberRequestDtoSchema
>;

export const transferGroupMemberRequestDtoSchema = z.object({
  targetGroupId: uuidSchema,
  justification: membershipJustificationSchema,
  replacementSubmitterRegistrationId: uuidSchema.optional(),
});
export type TransferGroupMemberRequestDtoInput = z.infer<
  typeof transferGroupMemberRequestDtoSchema
>;

/**
 * `POST /coordinator/projects/assign-supervisor` (FR-081/FR-082): single
 * or bulk assignment, all-or-nothing (decision 11); every project must
 * have a current submitted topic proposal (BR-05).
 */
export const assignSupervisorRequestDtoSchema = z
  .object({
    projectIds: z.array(uuidSchema).min(1).max(1000),
    supervisorRecordId: uuidSchema,
  })
  .superRefine((value, ctx) => {
    if (new Set(value.projectIds).size !== value.projectIds.length) {
      ctx.addIssue({
        code: "custom",
        path: ["projectIds"],
        message: "projectIds must not contain duplicates.",
      });
    }
  });
export type AssignSupervisorRequestDtoInput = z.infer<
  typeof assignSupervisorRequestDtoSchema
>;


/**
 * `GET /coordinator/supervisors` (F-24 selector + F-25-lite, decision 2):
 * only assignable supervisors — AVAILABLE eligibility (AC-F16-02), ACTIVE
 * account, active PROJECT_SUPERVISOR role — with the derived read-only
 * workload count. No F-26 limit is enforced (OD-04) and no FR-053
 * permitted-programme/department gate exists (decision 3, deferred):
 * any AVAILABLE supervisor in the institution is selectable. Email and
 * institutional ID are not serialised to coordinators (minimisation).
 */
export const coordinatorSupervisorSelectorItemDtoSchema = z.object({
  supervisorRecordId: uuidSchema,
  supervisorUserId: uuidSchema,
  fullName: z.string(),
  academicTitle: z.string(),
  primaryDepartmentId: uuidSchema,
  primaryDepartmentName: z.string(),
  specializationTags: z.array(z.string()),
  eligibilityStatus: supervisorEligibilityStatusSchema,
  activeAssignedProjectsCount: z.number().int().nonnegative(),
});
export type CoordinatorSupervisorSelectorItemDtoInput = z.infer<
  typeof coordinatorSupervisorSelectorItemDtoSchema
>;

export const coordinatorSupervisorSelectorListDtoSchema = z.object({
  items: z.array(coordinatorSupervisorSelectorItemDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type CoordinatorSupervisorSelectorListDtoInput = z.infer<
  typeof coordinatorSupervisorSelectorListDtoSchema
>;

/** One completed F-24 assignment (FR-081–FR-083). */
export const supervisorAssignmentDtoSchema = z.object({
  projectId: uuidSchema,
  projectType: projectTypeSchema,
  supervisorRecordId: uuidSchema,
  supervisorUserId: uuidSchema,
  supervisorFullName: z.string(),
  topicProposalId: uuidSchema,
  topicStatus: topicProposalStatusSchema,
  assignedAtUtc: isoDateTimeUtcSchema,
  /** Supervisor's institution-wide ACTIVE count after this batch. */
  activeAssignedProjectsCount: z.number().int().nonnegative(),
});
export type SupervisorAssignmentDtoInput = z.infer<
  typeof supervisorAssignmentDtoSchema
>;

export const assignSupervisorResultDtoSchema = z.object({
  assignments: z.array(supervisorAssignmentDtoSchema),
  assignedCount: z.number().int().nonnegative(),
});
export type AssignSupervisorResultDtoInput = z.infer<
  typeof assignSupervisorResultDtoSchema
>;

/**
 * `POST /coordinator/projects/{project_id}/reassign-supervisor`
 * (FR-084/FR-085): mandatory reason 10–500 chars (decision 12); the new
 * supervisor must be AVAILABLE and differ from the current one.
 */
export const reassignSupervisorRequestDtoSchema = z.object({
  newSupervisorRecordId: uuidSchema,
  reassignmentReason: z.string().trim().min(10).max(500),
});
export type ReassignSupervisorRequestDtoInput = z.infer<
  typeof reassignSupervisorRequestDtoSchema
>;

/**
 * One completed F-27 reassignment (FR-084/FR-085, Slice 4 Step 6).
 * IDs/statuses/names only — the reason and all topic content stay out
 * of the response (the reason is retained on the former history row
 * and in the audit justification). `topicStatus` is the current
 * proposal's status, preserved unchanged by the handover (BR-10);
 * null when no proposal exists (not reachable via F-24, which gates
 * on a submitted proposal, but history rows seeded otherwise must
 * still serialise honestly).
 */
export const supervisorReassignmentDtoSchema = z.object({
  projectId: uuidSchema,
  projectType: projectTypeSchema,
  lifecycleStatus: projectLifecycleStatusSchema,
  previousSupervisorRecordId: uuidSchema,
  previousSupervisorUserId: uuidSchema,
  previousSupervisorFullName: z.string(),
  supervisorRecordId: uuidSchema,
  supervisorUserId: uuidSchema,
  supervisorFullName: z.string(),
  topicProposalId: uuidSchema.nullable(),
  topicStatus: topicProposalStatusSchema.nullable(),
  reassignedAtUtc: isoDateTimeUtcSchema,
  /** New supervisor's institution-wide ACTIVE count after the handover. */
  activeAssignedProjectsCount: z.number().int().nonnegative(),
});
export type SupervisorReassignmentDtoInput = z.infer<
  typeof supervisorReassignmentDtoSchema
>;
