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
