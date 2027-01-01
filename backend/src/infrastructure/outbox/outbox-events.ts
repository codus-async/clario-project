/**
 * Transactional-outbox event types (F-71, AGENTS.md §3.6).
 *
 * Producers record an event row inside the business transaction; the relay
 * (`outbox-relay.ts`) turns it into an email after commit. Event type strings
 * are persisted, so they are constants here rather than literals scattered
 * across producers and the relay's template registry.
 */

/** Password-reset email carrying the encrypted single-use token (F-64). */
export const AUTH_PASSWORD_RESET_REQUESTED_EVENT =
  "AUTH_PASSWORD_RESET_REQUESTED";

/**
 * Onboarding invitation for a new institution's initial Institutional Admin
 * (F-01, FR-002), carrying the encrypted single-use activation token.
 */
export const INSTITUTION_ONBOARDING_INVITATION_EVENT =
  "INSTITUTION_ONBOARDING_INVITATION";

/**
 * Invitation for a Platform Admin account (F-05, FR-018) — both the
 * env-driven bootstrap of the first admin and later admin invites — carrying
 * the encrypted single-use activation token.
 */
export const PLATFORM_ADMIN_INVITATION_EVENT = "PLATFORM_ADMIN_INVITATION";

/**
 * Onboarding invitation for an institutional user created by an Institutional
 * Admin (F-13, FR-040) — also the resend path via recovery-assist — carrying
 * the encrypted single-use activation token.
 */
export const INSTITUTIONAL_USER_INVITATION_EVENT =
  "INSTITUTIONAL_USER_INVITATION";

/**
 * Subscription lifecycle notification (F-03/F-04): assignment, plan
 * selection, manual transitions and time-driven grace/expiry transitions
 * notify the institution's billing email. Carries no credential.
 */
export const SUBSCRIPTION_STATUS_CHANGED_EVENT =
  "SUBSCRIPTION_STATUS_CHANGED";

/**
 * Coordinator appointment notification (F-15, FR-051): the appointee is told
 * which (Programme, Session) they now coordinate and that MFA is mandatory.
 * Carries no credential. Revocation has no spec'd notification (FR-052), so
 * no revoke event exists.
 */
export const COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT =
  "COORDINATOR_APPOINTMENT_NOTIFICATION";

/**
 * Slice 4 project registration and allocation notifications (Modules C/D),
 * registered in Step 0 ahead of their producers (Steps 1–6): an unknown
 * event type wedges the relay, so producer and template must land together
 * and registering early is safe. Payloads carry summary context plus a deep
 * link only — never topic titles, feedback or other confidential academic
 * content (FR-248). Email-only; in-app notifications (F-72) are deferred.
 */

/** Cohort registration notification to the student (F-19, FR-061). */
export const COHORT_REGISTRATION_NOTIFICATION_EVENT =
  "COHORT_REGISTRATION_NOTIFICATION";

/** Group assignment notification to each member (F-22, FR-075). */
export const PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT =
  "PROJECT_GROUP_ASSIGNMENT_NOTIFICATION";

/** Designated-submitter transfer notification to the group (F-23, FR-078). */
export const PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT =
  "PROJECT_GROUP_SUBMITTER_NOTIFICATION";

/** Membership adjustment notification to affected students (F-22, FR-077). */
export const PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT =
  "PROJECT_GROUP_MEMBERSHIP_NOTIFICATION";

/** Topic submitted: notify coordinator or assigned supervisor (F-20, FR-064). */
export const TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT =
  "TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION";

/** Topic decision: notify the student/group (F-20, FR-066, F-75). */
export const TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT =
  "TOPIC_PROPOSAL_DECISION_NOTIFICATION";

/** Alternative-topic response: notify the supervisor (F-20, FR-068, F-75). */
export const TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT =
  "TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION";

/** Supervisor assignment: notify supervisor + student/group (F-24, FR-083). */
export const SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT =
  "SUPERVISOR_ASSIGNMENT_NOTIFICATION";

/** Supervisor reassignment: notify new + former + student/group (F-27, FR-085). */
export const SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT =
  "SUPERVISOR_REASSIGNMENT_NOTIFICATION";
