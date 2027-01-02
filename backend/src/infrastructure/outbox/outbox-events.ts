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
 * content (FR-248). Channel classification lives in
 * `notification-channels.ts` (F-72/F-73, Slice 7 Step 0).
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

/**
 * Slice 5 workspace/submission/deadline notifications (Modules E–H),
 * registered in Step 0 ahead of their producers (Steps 1–8) so the
 * relay never meets an unknown type. Payloads carry summary context
 * plus a deep link only — never document, feedback or discussion
 * content (FR-248). Channel classification lives in
 * `notification-channels.ts` (F-72/F-73, Slice 7 Step 0).
 */

/** Milestone deadline set/changed: notify students + supervisors (FR-097). */
export const MILESTONE_DEADLINE_NOTIFICATION_EVENT =
  "MILESTONE_DEADLINE_NOTIFICATION";

/** Formal submission received: notify assigned supervisor (FR-105). */
export const SUBMISSION_RECEIVED_NOTIFICATION_EVENT =
  "SUBMISSION_RECEIVED_NOTIFICATION";

/** Supervisor review decision: notify student/group (FR-110, F-75). */
export const SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT =
  "SUBMISSION_REVIEW_DECISION_NOTIFICATION";

/** Feedback/discussion posted: notify counterpart (FR-115). */
export const DISCUSSION_ENTRY_NOTIFICATION_EVENT =
  "DISCUSSION_ENTRY_NOTIFICATION";

/** Shared document uploaded/revised: notify other group members (F-37). */
export const SHARED_DOCUMENT_NOTIFICATION_EVENT =
  "SHARED_DOCUMENT_NOTIFICATION";

/** Extension requested: notify assigned supervisor (FR-141). */
export const EXTENSION_REQUESTED_NOTIFICATION_EVENT =
  "EXTENSION_REQUESTED_NOTIFICATION";

/** Extension recommended/declined: notify coordinator/student (FR-142). */
export const EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT =
  "EXTENSION_RECOMMENDATION_NOTIFICATION";

/** Extension decided: notify student/group + supervisor (FR-143). */
export const EXTENSION_DECISION_NOTIFICATION_EVENT =
  "EXTENSION_DECISION_NOTIFICATION";

/** Deadline reminder 7d/3d/24h: notify student/group + supervisor (FR-134). */
export const DEADLINE_REMINDER_NOTIFICATION_EVENT =
  "DEADLINE_REMINDER_NOTIFICATION";

/** Overdue alert: notify supervisor + coordinator + student (FR-137). */
export const OVERDUE_ALERT_NOTIFICATION_EVENT =
  "OVERDUE_ALERT_NOTIFICATION";

/** Late-penalty override: notify student/group (FR-150). */
export const LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT =
  "LATE_PENALTY_OVERRIDE_NOTIFICATION";

/**
 * Slice 6 examination notifications (F-46–F-62). Summary + deep link
 * only — never scores, feedback or topic content (FR-248, BR-17).
 */

/** Examiner appointed to a project: notify the examiner (FR-156). */
export const EXAMINER_APPOINTMENT_NOTIFICATION_EVENT =
  "EXAMINER_APPOINTMENT_NOTIFICATION";

/** Examiner removed before submit: notify the examiner (FR-157). */
export const EXAMINER_REMOVAL_NOTIFICATION_EVENT =
  "EXAMINER_REMOVAL_NOTIFICATION";

/**
 * Defence scheduled/rescheduled/cancelled/completed (F-49, FR-168):
 * notify students/group + supervisor + examiners with date/time/venue.
 * Instructions text never enters the payload.
 */
export const DEFENCE_SCHEDULE_NOTIFICATION_EVENT =
  "DEFENCE_SCHEDULE_NOTIFICATION";

/**
 * Examiner assessment submitted/edited (F-55, FR-188/FR-190): notify
 * coordinators of scope, summary + deep link only — never scores,
 * feedback or edit reason (FR-248, BR-17). `action` distinguishes a
 * first submission from a post-approval edit needing re-approval.
 */
export const EXAMINER_ASSESSMENT_NOTIFICATION_EVENT =
  "EXAMINER_ASSESSMENT_NOTIFICATION";

/**
 * Supervisor performance assessment submitted/edited (F-56,
 * FR-196/FR-197): notify coordinators of scope, summary + deep
 * link only — never scores, feedback or edit reason (FR-248,
 * BR-17). `action` distinguishes a first submission from a
 * post-approval edit needing re-approval.
 */
export const SUPERVISOR_ASSESSMENT_NOTIFICATION_EVENT =
  "SUPERVISOR_ASSESSMENT_NOTIFICATION";

/**
 * Results consolidated (F-58, FR-202): notify coordinators of scope
 * that a project is ready for approval review. Summary + deep link
 * only — never scores, grades or feedback (FR-248, BR-17).
 */
export const RESULT_CONSOLIDATION_NOTIFICATION_EVENT =
  "RESULT_CONSOLIDATION_NOTIFICATION";

/**
 * Assessment reminder (F-57, FR-201): coordinator-triggered reminder
 * to an examiner/supervisor with an outstanding assessment. Summary
 * + deep link only — never scores or feedback (FR-248).
 */
export const ASSESSMENT_REMINDER_NOTIFICATION_EVENT =
  "ASSESSMENT_REMINDER_NOTIFICATION";

/**
 * Results published (F-60, FR-211): notify each student that their
 * result breakdown is available. Summary + deep link only — never
 * scores, grades, outcome or feedback (FR-248, BR-25).
 */
export const RESULT_PUBLICATION_NOTIFICATION_EVENT =
  "RESULT_PUBLICATION_NOTIFICATION";

/**
 * Every outbox event type producers may emit, in registration order.
 * The notification channel registry (`notification-channels.ts`) is
 * keyed by this union, so a new event type cannot compile until it is
 * explicitly classified for in-app delivery (Slice 7 decision 3,
 * default-deny: unclassified types are email-only at runtime).
 */
export const OUTBOX_EVENT_TYPES = [
  AUTH_PASSWORD_RESET_REQUESTED_EVENT,
  INSTITUTION_ONBOARDING_INVITATION_EVENT,
  PLATFORM_ADMIN_INVITATION_EVENT,
  INSTITUTIONAL_USER_INVITATION_EVENT,
  SUBSCRIPTION_STATUS_CHANGED_EVENT,
  COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
  COHORT_REGISTRATION_NOTIFICATION_EVENT,
  PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT,
  PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
  PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
  TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT,
  TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
  TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT,
  SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT,
  SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT,
  MILESTONE_DEADLINE_NOTIFICATION_EVENT,
  SUBMISSION_RECEIVED_NOTIFICATION_EVENT,
  SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT,
  DISCUSSION_ENTRY_NOTIFICATION_EVENT,
  SHARED_DOCUMENT_NOTIFICATION_EVENT,
  EXTENSION_REQUESTED_NOTIFICATION_EVENT,
  EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT,
  EXTENSION_DECISION_NOTIFICATION_EVENT,
  DEADLINE_REMINDER_NOTIFICATION_EVENT,
  OVERDUE_ALERT_NOTIFICATION_EVENT,
  LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT,
  EXAMINER_APPOINTMENT_NOTIFICATION_EVENT,
  EXAMINER_REMOVAL_NOTIFICATION_EVENT,
  DEFENCE_SCHEDULE_NOTIFICATION_EVENT,
  EXAMINER_ASSESSMENT_NOTIFICATION_EVENT,
  SUPERVISOR_ASSESSMENT_NOTIFICATION_EVENT,
  RESULT_CONSOLIDATION_NOTIFICATION_EVENT,
  ASSESSMENT_REMINDER_NOTIFICATION_EVENT,
  RESULT_PUBLICATION_NOTIFICATION_EVENT,
] as const;

export type OutboxEventType = (typeof OUTBOX_EVENT_TYPES)[number];
