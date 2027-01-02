export const ERROR_CODES = {
  UNAUTHORIZED_SESSION: "UNAUTHORIZED_SESSION",
  UNAUTHENTICATED: "UNAUTHENTICATED",
  SESSION_EXPIRED_OR_REVOKED: "SESSION_EXPIRED_OR_REVOKED",
  ACCOUNT_TEMPORARILY_LOCKED: "ACCOUNT_TEMPORARILY_LOCKED",
  COMPROMISED_OR_WEAK_PASSWORD: "COMPROMISED_OR_WEAK_PASSWORD",
  MFA_ENROLLMENT_REQUIRED: "MFA_ENROLLMENT_REQUIRED",
  MFA_CHALLENGE_REQUIRED: "MFA_CHALLENGE_REQUIRED",
  TENANT_SUSPENDED_F01: "TENANT_SUSPENDED_F01",
  RESOURCE_NOT_FOUND: "RESOURCE_NOT_FOUND",
  VALIDATION_ERROR: "VALIDATION_ERROR",
  PAYLOAD_TOO_LARGE: "PAYLOAD_TOO_LARGE",
  CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED:
    "CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED",
  OUT_OF_ASSIGNMENT_SCOPE: "OUT_OF_ASSIGNMENT_SCOPE",
  SUBSCRIPTION_EXPIRED_RESTRICTED: "SUBSCRIPTION_EXPIRED_RESTRICTED",
  SERVICE_UNAVAILABLE: "SERVICE_UNAVAILABLE",

  BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR:
    "BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR",
  BR_08_DESIGNATED_SUBMITTER_ONLY: "BR_08_DESIGNATED_SUBMITTER_ONLY",
  BR_10_PRECEDING_MILESTONE_NOT_APPROVED:
    "BR_10_PRECEDING_MILESTONE_NOT_APPROVED",
  BR_16_EXAMINER_SUPERVISOR_CONFLICT:
    "BR_16_EXAMINER_SUPERVISOR_CONFLICT",
  BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION:
    "BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION",

  // Slice 4 state conflicts (pinned in Step 0): the session-bound scope
  // itself is not writable, distinct from field-validation errors for
  // body-referenced archived/CLOSED records (F-15 precedent). Duplicate
  // registration/allocation/group-code conflicts likewise stay
  // VALIDATION_ERROR field errors (F-13/F-15 duplicate precedent).
  CLOSED_ACADEMIC_SESSION_READ_ONLY: "CLOSED_ACADEMIC_SESSION_READ_ONLY",
  PROGRAMME_ARCHIVED: "PROGRAMME_ARCHIVED",

  // Slice 5 file-security and state conflicts (pinned in Step 0, F-76–F-78):
  // extension/magic-byte failures are client file errors; a malware hit is
  // unprocessable content; pending/rejected objects are never downloadable.
  // Milestone/submission/extension state conflicts are 409s, distinct from
  // field validation (Slice 4 precedent).
  UNSUPPORTED_FILE_EXTENSION: "UNSUPPORTED_FILE_EXTENSION",
  FILE_MAGIC_BYTE_MISMATCH: "FILE_MAGIC_BYTE_MISMATCH",
  MALICIOUS_FILE_DETECTED: "MALICIOUS_FILE_DETECTED",
  DOCUMENT_NOT_AVAILABLE: "DOCUMENT_NOT_AVAILABLE",
  MILESTONE_LOCKED: "MILESTONE_LOCKED",
  MILESTONE_ALREADY_APPROVED: "MILESTONE_ALREADY_APPROVED",
  SUBMISSION_ALREADY_AWAITING_REVIEW: "SUBMISSION_ALREADY_AWAITING_REVIEW",
  SUBMISSION_REVIEW_STATE_CONFLICT: "SUBMISSION_REVIEW_STATE_CONFLICT",
  EXTENSION_REQUEST_STATE_CONFLICT: "EXTENSION_REQUEST_STATE_CONFLICT",
  SHARED_DOCUMENT_STATE_CONFLICT: "SHARED_DOCUMENT_STATE_CONFLICT",

  // Slice 6 examination/assessment/results state conflicts (F-46–F-62):
  // the structure is immutable once an assessment is submitted (FR-177).
  ASSESSMENT_STRUCTURE_LOCKED: "ASSESSMENT_STRUCTURE_LOCKED",
  EXAMINER_APPOINTMENT_STATE_CONFLICT:
    "EXAMINER_APPOINTMENT_STATE_CONFLICT",
  DEFENCE_SCHEDULE_STATE_CONFLICT: "DEFENCE_SCHEDULE_STATE_CONFLICT",
  DEFENCE_SCHEDULE_CONFLICT: "DEFENCE_SCHEDULE_CONFLICT",
  ASSESSMENT_STATE_CONFLICT: "ASSESSMENT_STATE_CONFLICT",
  ASSESSMENT_CONSOLIDATION_INCOMPLETE:
    "ASSESSMENT_CONSOLIDATION_INCOMPLETE",
  // Slice 6 Step 7 (F-59–F-62): approval/publication state conflicts
  // are 409s; an own-but-unpublished breakdown is 403 (FR-215).
  RESULT_APPROVAL_STATE_CONFLICT: "RESULT_APPROVAL_STATE_CONFLICT",
  RESULT_PUBLICATION_STATE_CONFLICT: "RESULT_PUBLICATION_STATE_CONFLICT",
  RESULT_NOT_PUBLISHED: "RESULT_NOT_PUBLISHED",
} as const;

export type DocumentedErrorCode =
  (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const ERROR_METADATA: Record<
  DocumentedErrorCode,
  { status: number; title: string }
> = {
  UNAUTHORIZED_SESSION: {
    status: 401,
    title: "Unauthorized Session",
  },
  UNAUTHENTICATED: {
    status: 401,
    title: "Unauthenticated",
  },
  SESSION_EXPIRED_OR_REVOKED: {
    status: 401,
    title: "Session Expired or Revoked",
  },
  ACCOUNT_TEMPORARILY_LOCKED: {
    status: 429,
    title: "Account Temporarily Locked",
  },
  COMPROMISED_OR_WEAK_PASSWORD: {
    status: 400,
    title: "Compromised or Weak Password",
  },
  MFA_ENROLLMENT_REQUIRED: {
    status: 403,
    title: "MFA Enrollment Required",
  },
  MFA_CHALLENGE_REQUIRED: {
    status: 403,
    title: "MFA Challenge Required",
  },
  TENANT_SUSPENDED_F01: {
    status: 403,
    title: "Tenant Suspended",
  },
  RESOURCE_NOT_FOUND: {
    status: 404,
    title: "Resource Not Found",
  },
  VALIDATION_ERROR: {
    status: 400,
    title: "Validation Error",
  },
  PAYLOAD_TOO_LARGE: {
    status: 413,
    title: "Payload Too Large",
  },
  CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED: {
    status: 403,
    title: "Confidential Academic Record Access Blocked",
  },
  OUT_OF_ASSIGNMENT_SCOPE: {
    status: 403,
    title: "Access Outside Assignment Scope",
  },
  SUBSCRIPTION_EXPIRED_RESTRICTED: {
    status: 402,
    title: "Subscription Expired",
  },
  BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR: {
    status: 409,
    title: "Topic Proposal Required Before Supervisor Assignment",
  },
  BR_08_DESIGNATED_SUBMITTER_ONLY: {
    status: 409,
    title: "Designated Submitter Required",
  },
  BR_10_PRECEDING_MILESTONE_NOT_APPROVED: {
    status: 409,
    title: "Preceding Milestone Not Approved",
  },
  BR_16_EXAMINER_SUPERVISOR_CONFLICT: {
    status: 409,
    title: "Conflict of Interest Violation (BR-16)",
  },
  BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION: {
    status: 409,
    title: "Assessment Locked After Publication",
  },
  CLOSED_ACADEMIC_SESSION_READ_ONLY: {
    status: 409,
    title: "Closed Academic Session Is Read-Only",
  },
  PROGRAMME_ARCHIVED: {
    status: 409,
    title: "Programme Archived",
  },
  SERVICE_UNAVAILABLE: {
    status: 503,
    title: "Service Unavailable",
  },
  UNSUPPORTED_FILE_EXTENSION: {
    status: 400,
    title: "Unsupported File Extension",
  },
  FILE_MAGIC_BYTE_MISMATCH: {
    status: 400,
    title: "File Content Does Not Match Its Extension",
  },
  MALICIOUS_FILE_DETECTED: {
    status: 422,
    title: "Malicious File Detected",
  },
  DOCUMENT_NOT_AVAILABLE: {
    status: 409,
    title: "Document Not Available For Download",
  },
  MILESTONE_LOCKED: {
    status: 409,
    title: "Milestone Locked",
  },
  MILESTONE_ALREADY_APPROVED: {
    status: 409,
    title: "Milestone Already Approved",
  },
  SUBMISSION_ALREADY_AWAITING_REVIEW: {
    status: 409,
    title: "Submission Already Awaiting Review",
  },
  SUBMISSION_REVIEW_STATE_CONFLICT: {
    status: 409,
    title: "Submission Is Not Awaiting Review",
  },
  EXTENSION_REQUEST_STATE_CONFLICT: {
    status: 409,
    title: "Extension Request State Conflict",
  },
  SHARED_DOCUMENT_STATE_CONFLICT: {
    status: 409,
    title: "Shared Document State Conflict",
  },
  ASSESSMENT_STRUCTURE_LOCKED: {
    status: 409,
    title: "Assessment Structure Locked",
  },
  EXAMINER_APPOINTMENT_STATE_CONFLICT: {
    status: 409,
    title: "Examiner Appointment State Conflict",
  },
  DEFENCE_SCHEDULE_STATE_CONFLICT: {
    status: 409,
    title: "Defence Schedule State Conflict",
  },
  DEFENCE_SCHEDULE_CONFLICT: {
    status: 409,
    title: "Defence Schedule Conflict",
  },
  ASSESSMENT_STATE_CONFLICT: {
    status: 409,
    title: "Assessment State Conflict",
  },
  ASSESSMENT_CONSOLIDATION_INCOMPLETE: {
    status: 409,
    title: "Assessments Incomplete For Consolidation",
  },
  RESULT_APPROVAL_STATE_CONFLICT: {
    status: 409,
    title: "Results Are Not Ready For Approval",
  },
  RESULT_PUBLICATION_STATE_CONFLICT: {
    status: 409,
    title: "Results Are Not Approved For Publication",
  },
  RESULT_NOT_PUBLISHED: {
    status: 403,
    title: "Result Not Yet Published",
  },
};
