import { z } from "zod";

import {
  DocumentCategory,
  ExtensionRequestStatus,
  LatePenaltyCalculationMode,
  MilestoneType,
  ProjectMilestoneState,
  ReviewDecision,
  DiscussionEntryType,
} from "../enums/contracts.js";
import {
  allowedFileExtensionSchema,
  allowedMimeTypeSchema,
  fileSizeBytesSchema,
  MAX_UPLOAD_FILE_SIZE_BYTES,
} from "./files.js";
import { isoDateTimeUtcSchema } from "./scalars.js";

/**
 * Slice 5 shared contracts (F-28–F-44, F-76–F-80), registered in Step 0
 * (storage enabler) ahead of the milestone/workspace/submission endpoints
 * so every later step validates against one contract.
 *
 * Approved Slice 5 defaults recorded here: single-shot streamed upload
 * through the API with idempotency-token retry (decision 4), API-streamed
 * downloads with no presigned URLs (decision 5), coordinator
 * metadata-only visibility with extension evidence as the one download
 * exception (decision 6), "Due Soon" = 72 hours before the effective
 * deadline (decision 9), reminder thresholds fixed at 7d/3d/24h
 * (decision 18), grace buffer affects penalty only, never `is_late`
 * (decision 16), penalty rules non-retroactive and disabled by default
 * (decision 17). F-39 individual assessment has no fields here —
 * deferred to the assessment slice (decision 2).
 */

const uuidSchema = z.uuid();

export { MAX_UPLOAD_FILE_SIZE_BYTES };

/** Decision 9: a milestone is "Due Soon" within 72 hours of its deadline. */
export const MILESTONE_DUE_SOON_THRESHOLD_HOURS = 72;

/** Decision 18: fixed reminder thresholds before the effective deadline. */
export const DEADLINE_REMINDER_THRESHOLDS_HOURS = [168, 72, 24] as const;

export const documentCategorySchema = z.enum(DocumentCategory);
export type DocumentCategoryInput = z.infer<typeof documentCategorySchema>;

/** Mirrors `malware_scan_status_enum`; no TS enum exists in contracts.ts. */
export const MALWARE_SCAN_STATUSES = [
  "PENDING_SCAN",
  "CLEAN",
  "REJECTED_INFECTED",
] as const;
export const malwareScanStatusSchema = z.enum(MALWARE_SCAN_STATUSES);
export type MalwareScanStatus = z.infer<typeof malwareScanStatusSchema>;

export const milestoneTypeSchema = z.enum(MilestoneType);
export const reviewDecisionSchema = z.enum(ReviewDecision);
export const discussionEntryTypeSchema = z.enum(DiscussionEntryType);
export const extensionRequestStatusSchema = z.enum(ExtensionRequestStatus);
export const latePenaltyCalculationModeSchema = z.enum(
  LatePenaltyCalculationMode,
);

/** FR-152 override-status vocabulary shown to students/coordinators. */
export const LATE_PENALTY_OVERRIDE_STATUSES = [
  "ACTIVE",
  "OVERRIDDEN",
  "WAIVED",
] as const;
export const latePenaltyOverrideStatusSchema = z.enum(
  LATE_PENALTY_OVERRIDE_STATUSES,
);
export type LatePenaltyOverrideStatus = z.infer<
  typeof latePenaltyOverrideStatusSchema
>;

/**
 * Client-supplied upload idempotency token (DAT-05, decision 4): mapped
 * onto the unique `storage_objects.upload_idempotency_token` /
 * `submission_versions` token columns. A retry with the same token
 * returns the original object instead of duplicating it.
 */
export const uploadIdempotencyTokenSchema = z
  .string()
  .trim()
  .min(8)
  .max(120);

/** One stored document's metadata (F-76). Never carries bytes or keys. */
export const storageObjectDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  projectId: uuidSchema,
  uploadedByUserId: uuidSchema,
  documentCategory: documentCategorySchema,
  sanitizedFileName: z.string().min(1).max(255),
  validatedExtension: allowedFileExtensionSchema,
  validatedMimeType: allowedMimeTypeSchema,
  fileSizeBytes: fileSizeBytesSchema,
  sha256Checksum: z.string().regex(/^[0-9a-f]{64}$/),
  malwareScanStatus: malwareScanStatusSchema,
  isImmutableFormalVersion: z.boolean(),
  createdAtUtc: isoDateTimeUtcSchema,
});
export type StorageObjectDtoInput = z.infer<typeof storageObjectDtoSchema>;

/** Programme milestone configuration (F-29/F-30, Step 1). */
export const programmeMilestoneDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
  sequenceNumber: z.number().int().positive(),
  title: z.string().min(1).max(150),
  milestoneType: milestoneTypeSchema,
  description: z.string().nullable(),
  requirements: z.string().nullable(),
  permittedExtensions: z.array(allowedFileExtensionSchema).min(1),
  deadlineUtc: isoDateTimeUtcSchema,
});
export type ProgrammeMilestoneDtoInput = z.infer<
  typeof programmeMilestoneDtoSchema
>;

/** Per-project milestone progress state (F-31, Steps 1–4). */
export const projectMilestoneStateDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  milestoneId: uuidSchema,
  sequenceNumber: z.number().int().positive(),
  state: z.enum(ProjectMilestoneState),
  effectiveDeadlineUtc: isoDateTimeUtcSchema,
  isOverdue: z.boolean(),
  isDueSoon: z.boolean(),
  latestVersionNumber: z.number().int().nonnegative(),
  approvedVersionId: uuidSchema.nullable(),
});
export type ProjectMilestoneStateDtoInput = z.infer<
  typeof projectMilestoneStateDtoSchema
>;

/** One immutable formal submission version (F-32/F-35, Step 3). */
export const submissionVersionDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  milestoneId: uuidSchema,
  versionNumber: z.number().int().positive(),
  parentVersionId: uuidSchema.nullable(),
  storageObjectId: uuidSchema,
  submittedByUserId: uuidSchema,
  serverReceiptUtc: isoDateTimeUtcSchema,
  isLate: z.boolean(),
  lateDurationMinutes: z.number().int().nonnegative(),
  lateDurationDaysCeil: z.number().int().nonnegative(),
  revisionSummary: z.string().nullable(),
  reviewDecision: reviewDecisionSchema,
});
export type SubmissionVersionDtoInput = z.infer<
  typeof submissionVersionDtoSchema
>;

/** Version-bound feedback/discussion entry (F-33/F-34, Step 4; BR-27). */
export const submissionDiscussionDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  submissionVersionId: uuidSchema,
  entryType: discussionEntryTypeSchema,
  authorUserId: uuidSchema,
  body: z.string().min(1),
  annotatedAttachmentObjectId: uuidSchema.nullable(),
  createdAtUtc: isoDateTimeUtcSchema,
});
export type SubmissionDiscussionDtoInput = z.infer<
  typeof submissionDiscussionDtoSchema
>;

/** Deadline extension request chain (F-42, Step 6). */
export const deadlineExtensionRequestDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  milestoneId: uuidSchema,
  originalEffectiveDeadlineUtc: isoDateTimeUtcSchema,
  requestedNewDeadlineUtc: isoDateTimeUtcSchema,
  status: extensionRequestStatusSchema,
  supportingEvidenceObjectId: uuidSchema.nullable(),
  requestedByUserId: uuidSchema,
  requestedAtUtc: isoDateTimeUtcSchema,
});
export type DeadlineExtensionRequestDtoInput = z.infer<
  typeof deadlineExtensionRequestDtoSchema
>;

/** Late-penalty policy per Programme+Session (F-44, Step 7; OD-05). */
export const latePenaltyPolicyDtoSchema = z.object({
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
  enabled: z.boolean(),
  graceBufferMinutes: z.number().int().nonnegative(),
  calculationMode: latePenaltyCalculationModeSchema,
  /** NUMERIC(10,4) decimal string; never a float (AGENTS.md §3.4). */
  ratePerDay: z.string().regex(/^\d+\.\d{4}$/),
  maxCap: z.string().regex(/^\d+\.\d{4}$/),
});
export type LatePenaltyPolicyDtoInput = z.infer<
  typeof latePenaltyPolicyDtoSchema
>;

/**
 * Slice 5 Step 2 workspace/progress read-model contracts
 * (F-28/F-31/F-36/F-38, FR-086–FR-101, FR-119–FR-128). CamelCase DTOs;
 * the HTTP wire format stays snake_case, serialised by the backend
 * coordinator module. Coordinator payloads are metadata-only (approved
 * decision 6): topic titles, document filenames/notes and feedback text
 * are null/absent there even though the same workspace payload serves
 * students and the assigned supervisor. Defence schedule and published
 * result are present-but-null until those slices land — no fake data,
 * and no other group member's individual scores ever serialise
 * (FR-121).
 */

export const TOPIC_STATUS_OR_NONE = [
  "NO_TOPIC_PROPOSED",
  "SUBMITTED_AWAITING_SUPERVISOR",
  "UNDER_SUPERVISOR_REVIEW",
  "APPROVED",
  "REJECTED",
  "ALTERNATIVE_SUGGESTED",
  "SUPERSEDED",
] as const;
export const topicStatusOrNoneSchema = z.enum(TOPIC_STATUS_OR_NONE);
export type TopicStatusOrNone = z.infer<typeof topicStatusOrNoneSchema>;

export const PENDING_ACTIONS = [
  "TOPIC_AWAITING_REVIEW",
  "SUBMISSION_AWAITING_REVIEW",
  "EXTENSION_REQUEST_PENDING",
  "OVERDUE_SUBMISSION",
  // FR-088 lists it; no producer until the assessment slice, so the
  // filter is contract-complete but currently matches nothing.
  "PERFORMANCE_ASSESSMENT_PENDING",
] as const;
export const pendingActionSchema = z.enum(PENDING_ACTIONS);
export type PendingAction = z.infer<typeof pendingActionSchema>;

export const DEADLINE_INDICATORS = [
  "ON_TRACK",
  "DUE_SOON",
  "OVERDUE",
  "SUBMITTED_ON_TIME",
  "SUBMITTED_LATE",
  "APPROVED",
  "LOCKED",
] as const;
export const deadlineIndicatorSchema = z.enum(DEADLINE_INDICATORS);
export type DeadlineIndicator = z.infer<typeof deadlineIndicatorSchema>;

export const projectMilestoneStateValueSchema = z.enum(ProjectMilestoneState);

/** Compact per-milestone progress (FR-098/FR-100/FR-101). */
export const milestoneProgressDtoSchema = z.object({
  milestoneId: uuidSchema,
  sequenceNumber: z.number().int().positive(),
  title: z.string().min(1).max(150),
  milestoneType: milestoneTypeSchema,
  state: projectMilestoneStateValueSchema,
  effectiveDeadlineUtc: isoDateTimeUtcSchema,
  institutionTimezone: z.string().min(1),
  deadlineDisplay: z.string().min(1),
  deadlineIndicator: deadlineIndicatorSchema,
  isOverdue: z.boolean(),
  isDueSoon: z.boolean(),
  versionCount: z.number().int().nonnegative(),
  latestVersionNumber: z.number().int().nonnegative(),
  latestSubmittedAtUtc: isoDateTimeUtcSchema.nullable(),
  latestReviewDecision: reviewDecisionSchema.nullable(),
  approvedVersionId: uuidSchema.nullable(),
  approvedAtUtc: isoDateTimeUtcSchema.nullable(),
});
export type MilestoneProgressDtoInput = z.infer<
  typeof milestoneProgressDtoSchema
>;

/** Approved/total progress summary (FR-099). */
export const progressSummaryDtoSchema = z.object({
  totalMilestones: z.number().int().nonnegative(),
  approvedMilestones: z.number().int().nonnegative(),
  completionPercentage: z.number().min(0).max(100),
  currentMilestoneId: uuidSchema.nullable(),
  currentMilestoneSequence: z.number().int().positive().nullable(),
  currentMilestoneTitle: z.string().nullable(),
  currentMilestoneState: projectMilestoneStateValueSchema.nullable(),
  overdueCount: z.number().int().nonnegative(),
  pendingReviewCount: z.number().int().nonnegative(),
  pendingExtensionCount: z.number().int().nonnegative(),
});
export type ProgressSummaryDtoInput = z.infer<typeof progressSummaryDtoSchema>;

/** One project row on supervisor dashboard / coordinator monitoring. */
export const projectProgressSummaryDtoSchema = z.object({
  projectId: uuidSchema,
  programmeId: uuidSchema,
  programmeName: z.string(),
  programmeCode: z.string(),
  academicSessionId: uuidSchema,
  academicSessionLabel: z.string(),
  projectType: z.enum(["INDIVIDUAL", "GROUP"]),
  groupId: uuidSchema.nullable(),
  groupCode: z.string().nullable(),
  lifecycleStatus: z.string(),
  // Null on coordinator monitoring (metadata-only, decision 6).
  approvedTopicTitle: z.string().nullable(),
  topicStatus: topicStatusOrNoneSchema,
  assignedSupervisorUserId: uuidSchema.nullable(),
  assignedSupervisorName: z.string().nullable(),
  students: z.array(
    z.object({
      studentRegistrationId: uuidSchema,
      studentUserId: uuidSchema,
      fullName: z.string(),
      matriculationNumber: z.string(),
      isDesignatedSubmitter: z.boolean(),
    }),
  ),
  progress: progressSummaryDtoSchema,
  milestones: z.array(milestoneProgressDtoSchema),
  pendingActions: z.array(pendingActionSchema),
  isOverdue: z.boolean(),
  latestActivityAtUtc: isoDateTimeUtcSchema.nullable(),
  workspacePath: z.string(),
});
export type ProjectProgressSummaryDtoInput = z.infer<
  typeof projectProgressSummaryDtoSchema
>;

/**
 * Slice 5 Step 3 formal submission contracts (F-32/F-35/F-43,
 * FR-102–FR-107, FR-116–FR-118, FR-145–FR-147). A version becomes formal
 * only after server receipt, file validation, scan and version creation
 * commit together (DAT-03); retries carry the same idempotency token
 * and return the original version (DAT-05). Lateness is deadline-exact
 * server time — the grace buffer, when Step 7 configures one, affects
 * penalty only, never `isLate` (decision 16). Coordinator payloads are
 * metadata-only (decision 6): filename, notes, revision summary and
 * download path are null there.
 */

/** States from which a formal submission/resubmission may be made. */
export const SUBMITTABLE_MILESTONE_STATES = [
  "IN_PROGRESS_NOT_SUBMITTED",
  "REVISIONS_REQUESTED",
  "REJECTED",
] as const;
export const submittableMilestoneStateSchema = z.enum(
  SUBMITTABLE_MILESTONE_STATES,
);
export type SubmittableMilestoneState = z.infer<
  typeof submittableMilestoneStateSchema
>;

/** Late-penalty consequence attached to a version (F-44, Step 7). */
export const submissionLatePenaltyDtoSchema = z.object({
  id: uuidSchema,
  /** NUMERIC(10,4) decimal strings; never floats (AGENTS.md §3.4). */
  calculatedPenaltyMarks: z.string().regex(/^-?\d+\.\d{4}$/),
  overriddenPenaltyMarks: z
    .string()
    .regex(/^-?\d+\.\d{4}$/)
    .nullable(),
  effectivePenaltyMarks: z.string().regex(/^-?\d+\.\d{4}$/),
  isOverridden: z.boolean(),
  overrideStatus: latePenaltyOverrideStatusSchema,
});
export type SubmissionLatePenaltyDtoInput = z.infer<
  typeof submissionLatePenaltyDtoSchema
>;

/** One formal version as exposed in submission + history payloads. */
export const formalSubmissionVersionDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  milestoneId: uuidSchema,
  milestoneTitle: z.string().min(1).max(150),
  milestoneSequenceNumber: z.number().int().positive(),
  milestoneType: milestoneTypeSchema,
  versionNumber: z.number().int().positive(),
  parentVersionId: uuidSchema.nullable(),
  storageObjectId: uuidSchema,
  // Null on coordinator metadata-only payloads (decision 6).
  downloadPath: z.string().nullable(),
  sanitizedFileName: z.string().nullable(),
  validatedExtension: allowedFileExtensionSchema,
  fileSizeBytes: fileSizeBytesSchema,
  submittedByUserId: uuidSchema,
  submittedByFullName: z.string().nullable(),
  submissionNotes: z.string().nullable(),
  revisionSummary: z.string().nullable(),
  serverReceiptUtc: isoDateTimeUtcSchema,
  effectiveDeadlineUtc: isoDateTimeUtcSchema,
  institutionTimezone: z.string().min(1),
  deadlineDisplay: z.string().min(1),
  isLate: z.boolean(),
  lateDurationMinutes: z.number().int().nonnegative(),
  lateDurationDaysCeil: z.number().int().nonnegative(),
  reviewDecision: reviewDecisionSchema,
  reviewedBySupervisorId: uuidSchema.nullable(),
  reviewedAtUtc: isoDateTimeUtcSchema.nullable(),
  progressState: projectMilestoneStateValueSchema,
  latePenalty: submissionLatePenaltyDtoSchema.nullable(),
  idempotentReplay: z.boolean(),
});
export type FormalSubmissionVersionDtoInput = z.infer<
  typeof formalSubmissionVersionDtoSchema
>;

/**
 * Slice 5 Step 4 review/feedback/discussion contracts (F-33/F-34,
 * FR-106–FR-115). Review decisions are the assigned supervisor's alone
 * (BR-26 coordinator read-only monitoring, decision 6 — coordinator
 * payloads carry decision/status/timestamp/reviewer, never feedback
 * text); feedback is a version-bound FORMAL_REVIEW_FEEDBACK discussion
 * entry (FR-111), discussions are version-bound only (BR-27, no
 * free-floating chat) and append-only in v1 (decision 12). Final
 * approval marks the examination document by derivation (FR-107,
 * decision 10) and leaves lifecycle at FINAL_SUBMITTED (decision 11).
 */

/** Decisions a supervisor may record (PENDING is not a decision). */
export const SUBMISSION_REVIEW_DECISIONS = [
  "APPROVED",
  "REVISIONS_REQUESTED",
  "REJECTED",
] as const;
export const submissionReviewDecisionSchema = z.enum(
  SUBMISSION_REVIEW_DECISIONS,
);
export type SubmissionReviewDecision = z.infer<
  typeof submissionReviewDecisionSchema
>;

/** DB check: comment_body 1–5,000 chars. */
export const DISCUSSION_BODY_MAX_LENGTH = 5000;
/** Mandatory feedback on revisions/rejection must be substantive. */
export const REVIEW_FEEDBACK_MIN_LENGTH = 20;

export const reviewSubmissionRequestDtoSchema = z
  .object({
    decision: submissionReviewDecisionSchema,
    feedback: z
      .string()
      .trim()
      .max(DISCUSSION_BODY_MAX_LENGTH)
      .optional()
      .transform((value) =>
        value === undefined || value === "" ? undefined : value,
      ),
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
        message:
          "Feedback of at least 20 characters is required when requesting revisions or rejecting.",
      });
    }
  });
export type ReviewSubmissionRequestDtoInput = z.infer<
  typeof reviewSubmissionRequestDtoSchema
>;

export const postDiscussionRequestDtoSchema = z
  .object({
    commentBody: z.string().trim().min(1).max(DISCUSSION_BODY_MAX_LENGTH),
    // Students may only post DISCUSSION_COMMENT; FORMAL_REVIEW_FEEDBACK
    // is the assigned supervisor's (enforced by the service, FR-111).
    entryType: discussionEntryTypeSchema.default(DiscussionEntryType.DISCUSSION_COMMENT),
  })
  .strict();
export type PostDiscussionRequestDtoInput = z.infer<
  typeof postDiscussionRequestDtoSchema
>;

/** Annotated feedback attachment metadata (download via Step 0 route). */
export const discussionAttachmentDtoSchema = z.object({
  storageObjectId: uuidSchema,
  downloadPath: z.string(),
  sanitizedFileName: z.string().nullable(),
  validatedExtension: allowedFileExtensionSchema,
  fileSizeBytes: fileSizeBytesSchema,
});
export type DiscussionAttachmentDtoInput = z.infer<
  typeof discussionAttachmentDtoSchema
>;

/** One version-bound feedback/discussion entry as exposed on the wire. */
export const discussionEntryDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  submissionVersionId: uuidSchema,
  milestoneId: uuidSchema,
  milestoneTitle: z.string().min(1).max(150),
  milestoneSequenceNumber: z.number().int().positive(),
  versionNumber: z.number().int().positive(),
  entryType: discussionEntryTypeSchema,
  authorUserId: uuidSchema,
  authorFullName: z.string().nullable(),
  authorRole: z.string(),
  commentBody: z.string().min(1).max(DISCUSSION_BODY_MAX_LENGTH),
  annotatedAttachment: discussionAttachmentDtoSchema.nullable(),
  createdAtUtc: isoDateTimeUtcSchema,
});
export type DiscussionEntryDtoInput = z.infer<
  typeof discussionEntryDtoSchema
>;

/** Review outcome (FR-110): decision, timestamp, reviewer, unlock. */
export const submissionReviewResultDtoSchema = z.object({
  submissionVersionId: uuidSchema,
  projectId: uuidSchema,
  milestoneId: uuidSchema,
  milestoneTitle: z.string().min(1).max(150),
  milestoneSequenceNumber: z.number().int().positive(),
  milestoneType: milestoneTypeSchema,
  versionNumber: z.number().int().positive(),
  decision: submissionReviewDecisionSchema,
  progressState: projectMilestoneStateValueSchema,
  reviewedBySupervisorId: uuidSchema,
  reviewedByFullName: z.string().nullable(),
  reviewedAtUtc: isoDateTimeUtcSchema,
  feedbackEntryId: uuidSchema.nullable(),
  annotatedAttachmentObjectId: uuidSchema.nullable(),
  nextMilestone: z
    .object({
      milestoneId: uuidSchema,
      sequenceNumber: z.number().int().positive(),
      title: z.string().min(1).max(150),
      progressState: projectMilestoneStateValueSchema,
    })
    .nullable(),
  /** FR-107/decision 10: approved final version, derived. */
  isExaminationDocument: z.boolean(),
  lifecycleStatus: z.string(),
});
export type SubmissionReviewResultDtoInput = z.infer<
  typeof submissionReviewResultDtoSchema
>;

/**
 * Slice 5 Step 5 shared group document contracts (F-37,
 * FR-122–FR-126). Any active group member uploads/revises/archives
 * (BR-08 gates only promotion to a formal submission); the assigned
 * supervisor reads/downloads; coordinator payloads are metadata-only
 * (decision 6: title, filename, revision notes and download path
 * null). Archive hides from the active list while revisions stay
 * member-downloadable (decision 13); promotion copies bytes to a new
 * immutable formal object, never aliases (BR-11). The schema has no
 * description column, so metadata editing is title + milestone tag.
 */

/** FR-124/validations: document title 3–150 chars. */
export const SHARED_DOCUMENT_TITLE_MIN_LENGTH = 3;
export const SHARED_DOCUMENT_TITLE_MAX_LENGTH = 150;
/** DB check: revision_notes ≤ 500 chars. */
export const SHARED_DOCUMENT_REVISION_NOTES_MAX_LENGTH = 500;

export const SHARED_DOCUMENT_STATUSES = ["ACTIVE", "ARCHIVED"] as const;
export const sharedDocumentStatusSchema = z.enum(SHARED_DOCUMENT_STATUSES);
export type SharedDocumentStatus = z.infer<typeof sharedDocumentStatusSchema>;

export const createSharedDocumentRequestDtoSchema = z
  .object({
    documentTitle: z
      .string()
      .trim()
      .min(SHARED_DOCUMENT_TITLE_MIN_LENGTH)
      .max(SHARED_DOCUMENT_TITLE_MAX_LENGTH),
    targetMilestoneId: uuidSchema.optional(),
    revisionNotes: z
      .string()
      .trim()
      .max(SHARED_DOCUMENT_REVISION_NOTES_MAX_LENGTH)
      .optional()
      .transform((value) =>
        value === undefined || value === "" ? undefined : value,
      ),
  })
  .strict();
export type CreateSharedDocumentRequestDtoInput = z.infer<
  typeof createSharedDocumentRequestDtoSchema
>;

export const reviseSharedDocumentRequestDtoSchema = z
  .object({
    revisionNotes: z
      .string()
      .trim()
      .max(SHARED_DOCUMENT_REVISION_NOTES_MAX_LENGTH)
      .optional()
      .transform((value) =>
        value === undefined || value === "" ? undefined : value,
      ),
  })
  .strict();
export type ReviseSharedDocumentRequestDtoInput = z.infer<
  typeof reviseSharedDocumentRequestDtoSchema
>;

/** Metadata patch (FR-124): title and/or milestone tag (null clears). */
export const patchSharedDocumentRequestDtoSchema = z
  .object({
    documentTitle: z
      .string()
      .trim()
      .min(SHARED_DOCUMENT_TITLE_MIN_LENGTH)
      .max(SHARED_DOCUMENT_TITLE_MAX_LENGTH)
      .optional(),
    targetMilestoneId: uuidSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.documentTitle !== undefined ||
      value.targetMilestoneId !== undefined,
    { message: "At least one metadata field must be supplied." },
  );
export type PatchSharedDocumentRequestDtoInput = z.infer<
  typeof patchSharedDocumentRequestDtoSchema
>;

/** Promotion (FR-126): designated submitter only (BR-08). */
export const promoteSharedDocumentRequestDtoSchema = z
  .object({
    milestoneId: uuidSchema,
    /** Defaults to the document's latest revision. */
    revisionNumber: z.number().int().positive().optional(),
    submissionNotes: z.string().trim().max(2000).optional(),
    revisionSummary: z.string().trim().min(10).max(2000).optional(),
  })
  .strict();
export type PromoteSharedDocumentRequestDtoInput = z.infer<
  typeof promoteSharedDocumentRequestDtoSchema
>;

/** One preserved revision (FR-125: uploader + timestamp). */
export const sharedDocumentRevisionDtoSchema = z.object({
  id: uuidSchema,
  sharedDocumentId: uuidSchema,
  revisionNumber: z.number().int().positive(),
  storageObjectId: uuidSchema,
  // Null on coordinator metadata-only payloads (decision 6).
  downloadPath: z.string().nullable(),
  sanitizedFileName: z.string().nullable(),
  validatedExtension: allowedFileExtensionSchema,
  fileSizeBytes: fileSizeBytesSchema,
  uploadedByUserId: uuidSchema,
  uploadedByFullName: z.string().nullable(),
  revisionNotes: z.string().nullable(),
  createdAtUtc: isoDateTimeUtcSchema,
});
export type SharedDocumentRevisionDtoInput = z.infer<
  typeof sharedDocumentRevisionDtoSchema
>;

/** One shared working document with its latest revision summary. */
export const sharedDocumentDtoSchema = z.object({
  id: uuidSchema,
  groupId: uuidSchema,
  projectId: uuidSchema,
  // Null on coordinator metadata-only payloads (decision 6).
  documentTitle: z.string().nullable(),
  targetMilestoneId: uuidSchema.nullable(),
  targetMilestoneTitle: z.string().nullable(),
  targetMilestoneSequenceNumber: z.number().int().positive().nullable(),
  status: sharedDocumentStatusSchema,
  currentRevisionNumber: z.number().int().positive(),
  latestRevision: sharedDocumentRevisionDtoSchema,
  lastUploadedByUserId: uuidSchema,
  lastUploadedByFullName: z.string().nullable(),
  createdAtUtc: isoDateTimeUtcSchema,
  updatedAtUtc: isoDateTimeUtcSchema,
  idempotentReplay: z.boolean(),
});
export type SharedDocumentDtoInput = z.infer<typeof sharedDocumentDtoSchema>;

/**
 * Slice 5 Step 6 deadline extension contracts (F-42, FR-140–FR-144,
 * BR-15). Two-tier chain: student (owner or any active group member,
 * decision 14) requests → assigned supervisor recommends/declines
 * with mandatory comments (FR-142) → coordinator approves/rejects
 * (FR-143); coordinator approval without a recommendation is
 * impossible (AC-F42-02). One open request per project+milestone
 * (decision 15); decided requests are immutable history (FR-144).
 * Coordinator payloads are metadata-only (decision 6: reason and
 * comments null) except the supporting-evidence download, which the
 * coordinator must judge. Deadlines are offset-bearing instants on
 * the wire, stored UTC, displayed with the institution timezone.
 */

/** DB check: student_reason 10–2,000 chars. */
export const EXTENSION_REASON_MIN_LENGTH = 10;
export const EXTENSION_REASON_MAX_LENGTH = 2000;
/** Supervisor/coordinator comments: mandatory, same bounds. */
export const EXTENSION_COMMENTS_MIN_LENGTH = 10;
export const EXTENSION_COMMENTS_MAX_LENGTH = 2000;

const extensionDeadlineInputSchema = z.iso.datetime({ offset: true });

export const createExtensionRequestDtoSchema = z
  .object({
    milestoneId: uuidSchema,
    requestedNewDeadlineUtc: extensionDeadlineInputSchema,
    studentReason: z
      .string()
      .trim()
      .min(EXTENSION_REASON_MIN_LENGTH)
      .max(EXTENSION_REASON_MAX_LENGTH),
  })
  .strict();
export type CreateExtensionRequestDtoInput = z.infer<
  typeof createExtensionRequestDtoSchema
>;

export const supervisorExtensionRecommendationDtoSchema = z
  .object({
    recommendation: z.enum(["RECOMMEND", "DECLINE"]),
    /** Optional adjusted date on RECOMMEND; forbidden on DECLINE. */
    recommendedDeadlineUtc: extensionDeadlineInputSchema.optional(),
    supervisorComments: z
      .string()
      .trim()
      .min(EXTENSION_COMMENTS_MIN_LENGTH)
      .max(EXTENSION_COMMENTS_MAX_LENGTH),
  })
  .strict()
  .refine(
    (value) =>
      value.recommendation === "RECOMMEND" ||
      value.recommendedDeadlineUtc === undefined,
    {
      message:
        "A declined recommendation cannot carry an adjusted deadline.",
      path: ["recommendedDeadlineUtc"],
    },
  );
export type SupervisorExtensionRecommendationDtoInput = z.infer<
  typeof supervisorExtensionRecommendationDtoSchema
>;

export const coordinatorExtensionDecisionDtoSchema = z
  .object({
    decision: z.enum(["APPROVE", "REJECT"]),
    /** Defaults to the recommended (else requested) deadline. */
    approvedExtendedDeadlineUtc: extensionDeadlineInputSchema.optional(),
    coordinatorComments: z
      .string()
      .trim()
      .min(EXTENSION_COMMENTS_MIN_LENGTH)
      .max(EXTENSION_COMMENTS_MAX_LENGTH),
  })
  .strict()
  .refine(
    (value) =>
      value.decision === "APPROVE" ||
      value.approvedExtendedDeadlineUtc === undefined,
    {
      message: "A rejection cannot carry an approved deadline.",
      path: ["approvedExtendedDeadlineUtc"],
    },
  );
export type CoordinatorExtensionDecisionDtoInput = z.infer<
  typeof coordinatorExtensionDecisionDtoSchema
>;

/** One extension request with its full decision history (FR-144). */
export const extensionRequestDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  milestoneId: uuidSchema,
  milestoneTitle: z.string().min(1).max(150),
  milestoneSequenceNumber: z.number().int().positive(),
  status: extensionRequestStatusSchema,
  originalEffectiveDeadlineUtc: isoDateTimeUtcSchema,
  requestedNewDeadlineUtc: isoDateTimeUtcSchema,
  // Null on coordinator metadata-only payloads (decision 6).
  studentReason: z.string().nullable(),
  supportingEvidenceObjectId: uuidSchema.nullable(),
  // Coordinator/supervisor/student may download evidence (decision 6
  // exception); null when no evidence was supplied.
  evidenceDownloadPath: z.string().nullable(),
  requestedByUserId: uuidSchema,
  requestedByFullName: z.string().nullable(),
  requestedAtUtc: isoDateTimeUtcSchema,
  supervisorUserId: uuidSchema.nullable(),
  supervisorRecommendedDeadlineUtc: isoDateTimeUtcSchema.nullable(),
  supervisorComments: z.string().nullable(),
  supervisorDecidedAtUtc: isoDateTimeUtcSchema.nullable(),
  coordinatorUserId: uuidSchema.nullable(),
  approvedExtendedDeadlineUtc: isoDateTimeUtcSchema.nullable(),
  coordinatorComments: z.string().nullable(),
  coordinatorDecidedAtUtc: isoDateTimeUtcSchema.nullable(),
  /** State effective deadline after any approval (FR-096). */
  currentEffectiveDeadlineUtc: isoDateTimeUtcSchema,
  institutionTimezone: z.string().min(1),
  metadataOnly: z.boolean(),
  idempotentReplay: z.boolean(),
});
export type ExtensionRequestDtoInput = z.infer<
  typeof extensionRequestDtoSchema
>;

/**
 * Slice 5 Step 7 late-penalty contracts (F-44, FR-148–FR-152, OD-05).
 * Default is disabled/advisory with zero deduction until a coordinator
 * configures a rule (decision 17, non-retroactive). Grace affects
 * penalty only, never `isLate` (decision 16). Rates/caps/marks are
 * NUMERIC(10,4) strings, never floats (AGENTS.md §3.4), bounded to the
 * 100-mark scale. Consistency (flagged Step 7 decisions):
 * `penaltiesEnabled=true` with `DISABLED_ADVISORY_ONLY` is rejected as
 * inconsistent rather than silently normalised; an enabled
 * non-disabled mode requires rate > 0 and cap > 0 (a zero cap is not
 * "no cap" — it would silently zero every penalty). A disabled mode
 * or `penaltiesEnabled=false` is advisory-zero at calculation time
 * whatever rate/cap/grace are stored, so a stored configuration can
 * be re-enabled later. PERCENTAGE_PER_DAY is interpreted, pending
 * OD-05, as percent of the 100-mark scale per day, so marks deducted
 * = rate × days.
 */

/** Sanity cap: grace buffer at most 7 days. */
export const LATE_PENALTY_GRACE_BUFFER_MAX_MINUTES = 10_080;
/** Rates, caps and override values are bounded to the 100-mark scale. */
export const LATE_PENALTY_MAX_MARKS = "100.0000";
/** DB check: override_reason 10–1,000 chars (FR-150, AC-F44-03). */
export const LATE_PENALTY_OVERRIDE_JUSTIFICATION_MIN_LENGTH = 10;
export const LATE_PENALTY_OVERRIDE_JUSTIFICATION_MAX_LENGTH = 1_000;

export const LATE_PENALTY_OVERRIDE_ACTIONS = [
  "WAIVE_COMPLETELY",
  "ADJUST_VALUE",
] as const;
export const latePenaltyOverrideActionSchema = z.enum(
  LATE_PENALTY_OVERRIDE_ACTIONS,
);
export type LatePenaltyOverrideAction = z.infer<
  typeof latePenaltyOverrideActionSchema
>;

/** Exact NUMERIC(10,4) string in [0, 100.0000]; compared as integers. */
export const latePenaltyMarksSchema = z
  .string()
  .regex(/^\d+\.\d{4}$/)
  .refine(
    (value) => {
      const [whole, fraction] = value.split(".") as [string, string];
      return Number(whole) * 10_000 + Number(fraction) <= 1_000_000;
    },
    { message: `Must be at most ${LATE_PENALTY_MAX_MARKS}.` },
  );

function isPositiveMarks(value: string): boolean {
  return /[1-9]/.test(value);
}

/** Full-replacement policy config (FR-148); scope never client-supplied. */
export const updateLatePenaltyPolicyRequestDtoSchema = z
  .object({
    penaltiesEnabled: z.boolean(),
    graceBufferMinutes: z
      .number()
      .int()
      .min(0)
      .max(LATE_PENALTY_GRACE_BUFFER_MAX_MINUTES),
    calculationMode: latePenaltyCalculationModeSchema,
    penaltyRatePerUnit: latePenaltyMarksSchema,
    maxPenaltyCap: latePenaltyMarksSchema,
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.penaltiesEnabled &&
      value.calculationMode === LatePenaltyCalculationMode.DISABLED_ADVISORY_ONLY
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["calculationMode"],
        message:
          "Penalties cannot be enabled with DISABLED_ADVISORY_ONLY mode.",
      });
      return;
    }
    if (value.penaltiesEnabled) {
      if (!isPositiveMarks(value.penaltyRatePerUnit)) {
        ctx.addIssue({
          code: "custom",
          path: ["penaltyRatePerUnit"],
          message: "An enabled penalty mode requires a rate above zero.",
        });
      }
      if (!isPositiveMarks(value.maxPenaltyCap)) {
        ctx.addIssue({
          code: "custom",
          path: ["maxPenaltyCap"],
          message:
            "An enabled penalty mode requires a maximum cap above zero.",
        });
      }
    }
  });
export type UpdateLatePenaltyPolicyRequestDtoInput = z.infer<
  typeof updateLatePenaltyPolicyRequestDtoSchema
>;

/** Policy as read back (FR-148/FR-152); unconfigured = advisory zero. */
export const latePenaltyPolicyResponseDtoSchema = z.object({
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
  isConfigured: z.boolean(),
  penaltiesEnabled: z.boolean(),
  graceBufferMinutes: z.number().int().nonnegative(),
  calculationMode: latePenaltyCalculationModeSchema,
  penaltyRatePerUnit: latePenaltyMarksSchema,
  maxPenaltyCap: latePenaltyMarksSchema,
  updatedByCoordinatorId: uuidSchema.nullable(),
  updatedAtUtc: isoDateTimeUtcSchema.nullable(),
});
export type LatePenaltyPolicyResponseDtoInput = z.infer<
  typeof latePenaltyPolicyResponseDtoSchema
>;

/**
 * Override/waive request (FR-150): ADJUST_VALUE requires a value
 * (service additionally bounds it to the calculated penalty);
 * WAIVE_COMPLETELY forces zero and must not carry a value at all.
 * Justification is mandatory (AC-F44-03).
 */
export const overrideLatePenaltyRequestDtoSchema = z
  .object({
    overrideAction: latePenaltyOverrideActionSchema,
    overriddenPenaltyMarks: latePenaltyMarksSchema.optional(),
    justification: z
      .string()
      .trim()
      .min(LATE_PENALTY_OVERRIDE_JUSTIFICATION_MIN_LENGTH)
      .max(LATE_PENALTY_OVERRIDE_JUSTIFICATION_MAX_LENGTH),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.overrideAction === "ADJUST_VALUE" &&
      value.overriddenPenaltyMarks === undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["overriddenPenaltyMarks"],
        message: "ADJUST_VALUE requires overriddenPenaltyMarks.",
      });
    }
    if (
      value.overrideAction === "WAIVE_COMPLETELY" &&
      value.overriddenPenaltyMarks !== undefined
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["overriddenPenaltyMarks"],
        message:
          "WAIVE_COMPLETELY forces zero and must not carry a value.",
      });
    }
  });
export type OverrideLatePenaltyRequestDtoInput = z.infer<
  typeof overrideLatePenaltyRequestDtoSchema
>;

/** One project late penalty with override state (FR-149–FR-152). */
export const latePenaltyDtoSchema = z.object({
  id: uuidSchema,
  projectId: uuidSchema,
  submissionVersionId: uuidSchema,
  milestoneId: uuidSchema,
  milestoneTitle: z.string().min(1).max(150),
  versionNumber: z.number().int().positive(),
  /** Deadline-exact minutes (F-43); grace is not subtracted here. */
  lateDurationMinutes: z.number().int().positive(),
  calculatedPenaltyMarks: latePenaltyMarksSchema,
  overriddenPenaltyMarks: latePenaltyMarksSchema.nullable(),
  effectivePenaltyMarks: latePenaltyMarksSchema,
  isOverridden: z.boolean(),
  overrideStatus: latePenaltyOverrideStatusSchema,
  overrideReason: z.string().nullable(),
  overriddenByCoordinatorId: uuidSchema.nullable(),
  overriddenAtUtc: isoDateTimeUtcSchema.nullable(),
  createdAtUtc: isoDateTimeUtcSchema,
});
export type LatePenaltyDtoInput = z.infer<typeof latePenaltyDtoSchema>;
