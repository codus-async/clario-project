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
};
