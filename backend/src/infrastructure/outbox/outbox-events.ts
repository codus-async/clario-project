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
