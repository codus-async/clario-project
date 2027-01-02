import { z } from "zod";

import type { PayloadCipher } from "../security/payload-cipher.js";
import type { EmailMessage } from "./email-sender.js";
import {
  AUTH_PASSWORD_RESET_REQUESTED_EVENT,
  COHORT_REGISTRATION_NOTIFICATION_EVENT,
  COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
  INSTITUTION_ONBOARDING_INVITATION_EVENT,
  INSTITUTIONAL_USER_INVITATION_EVENT,
  PLATFORM_ADMIN_INVITATION_EVENT,
  PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT,
  PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
  PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
  SUBSCRIPTION_STATUS_CHANGED_EVENT,
  SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT,
  SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT,
  TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT,
  TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
  TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT,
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
} from "./outbox-events.js";

/**
 * Rendering of outbox events into transactional emails (F-71).
 *
 * Only the event types producers actually emit are registered here — today
 * that is the F-64 password-reset request, the F-01 institution onboarding
 * invitation, the F-05 platform-admin invitation, the F-13 institutional
 * user invitation, the F-03/F-04 subscription status notification and the
 * F-15 coordinator appointment notification, plus the Slice 4 (F-19–F-24,
 * F-27) notifications registered in Step 0 ahead of their producers so the
 * relay never meets an unknown type when Steps 1–6 land. An
 * unregistered event type is a
 * hard error: the relay leaves the row unprocessed (and logs it) rather than
 * guessing at a template or silently dropping the notification. The F-72–
 * F-75 catalogue, tenant branding and HTML bodies land with those features.
 *
 * Bodies carry only the minimum context plus a deep link (FR-248); the one
 * credential that must travel — the single-use reset token — is decrypted
 * from its envelope here, at dispatch time, and never persisted in clear.
 */

/**
 * A rendered email plus its app-relative deep link (null for credential
 * mail, whose link carries a live token and is never persisted). The
 * relay uses the path for the in-app notification's target (F-72).
 */
export interface RenderedOutboxEmail extends EmailMessage {
  deepLinkPath: string | null;
}

export interface OutboxEventRecord {
  id: string;
  institutionId: string | null;
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  createdAt: Date;
}

export class UnknownOutboxEventTypeError extends Error {
  constructor(eventType: string) {
    super(`No email template is registered for outbox event type "${eventType}".`);
    this.name = "UnknownOutboxEventTypeError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class OutboxPayloadValidationError extends Error {
  constructor(eventType: string, detail: string) {
    super(`Outbox payload for "${eventType}" is invalid: ${detail}`);
    this.name = "OutboxPayloadValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const passwordResetPayloadSchema = z.object({
  email: z.email(),
  full_name: z.string().min(1),
  token_encrypted: z.string().min(1),
  expires_at_utc: z.iso.datetime(),
});

/** F-01 onboarding invitation payload (institution.service.ts producer). */
const onboardingInvitationPayloadSchema = z.object({
  institution_id: z.uuid(),
  email: z.email(),
  full_name: z.string().min(1),
  token_encrypted: z.string().min(1),
  expires_at_utc: z.iso.datetime(),
});

/** F-05 platform-admin invitation payload (platform-admin.service.ts). */
const platformAdminInvitationPayloadSchema = z.object({
  email: z.email(),
  full_name: z.string().min(1),
  token_encrypted: z.string().min(1),
  expires_at_utc: z.iso.datetime(),
  invitation_kind: z.enum(["BOOTSTRAP", "INVITE"]),
});

/** F-13 institutional user invitation payload (institution-user.service.ts). */
const institutionalUserInvitationPayloadSchema = z.object({
  institution_id: z.uuid(),
  institution_name: z.string().min(1),
  email: z.email(),
  full_name: z.string().min(1),
  token_encrypted: z.string().min(1),
  expires_at_utc: z.iso.datetime(),
  mfa_required: z.boolean(),
});

/** F-03/F-04 subscription status notification (subscription.service.ts). */
const subscriptionStatusChangedPayloadSchema = z.object({
  institution_id: z.uuid(),
  institution_name: z.string().min(1),
  email: z.email(),
  billing_legal_name: z.string().min(1),
  previous_status: z.string().nullable(),
  new_status: z.string().min(1),
  plan_name: z.string().min(1),
  current_period_end_utc: z.iso.datetime().nullable(),
  grace_period_end_utc: z.iso.datetime().nullable(),
});

/** F-15 coordinator appointment notification payload (FR-051). */
const coordinatorAppointmentNotificationPayloadSchema = z.object({
  institution_id: z.uuid(),
  institution_name: z.string().min(1),
  email: z.email(),
  full_name: z.string().min(1),
  programme_name: z.string().min(1),
  programme_code: z.string().min(1),
  academic_session_label: z.string().min(1),
});

/**
 * Slice 4 notification payloads (Modules C/D, Step 0 registration).
 * Summary context plus an optional producer-chosen deep link only — no
 * topic title, feedback or other confidential academic content ever enters
 * an email payload (FR-248, BR-25).
 */
const slice4NotificationBase = {
  institution_id: z.uuid(),
  institution_name: z.string().min(1),
  email: z.email(),
  full_name: z.string().min(1),
  programme_name: z.string().min(1),
  programme_code: z.string().min(1),
  academic_session_label: z.string().min(1),
  deep_link_path: z
    .string()
    .regex(/^\/(?!\/)/, "deep_link_path must be an app-relative path")
    .optional(),
};

/** F-19 cohort registration notification payload (FR-061). */
const cohortRegistrationNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  matriculation_number: z.string().min(1),
});

/** F-22 group assignment notification payload (FR-075). */
const projectGroupAssignmentNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  group_code: z.string().min(1),
});

/** F-23 designated-submitter notification payload (FR-078). */
const projectGroupSubmitterNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  group_code: z.string().min(1),
  is_designated_submitter: z.boolean(),
});

/** F-22 membership adjustment notification payload (FR-077). */
const projectGroupMembershipNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  group_code: z.string().min(1),
  change_kind: z.enum(["ADDED", "REMOVED"]),
});

/** F-20 topic submitted notification payload (FR-064). */
const topicProposalSubmittedNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
});

/** F-20 topic decision notification payload (FR-066, F-75). */
const topicProposalDecisionNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  decision: z.enum(["APPROVE", "REJECT", "SUGGEST_ALTERNATIVE"]),
});

/** F-20 alternative-topic response notification payload (FR-068, F-75). */
const topicAlternativeResponseNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  response: z.enum(["ACCEPT", "DECLINE"]),
});

/** F-24 supervisor assignment notification payload (FR-083). */
const supervisorAssignmentNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  recipient_kind: z.enum(["SUPERVISOR", "STUDENT"]),
  supervisor_full_name: z.string().min(1),
});

/** F-27 supervisor reassignment notification payload (FR-085). */
const supervisorReassignmentNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  recipient_kind: z.enum(["NEW_SUPERVISOR", "FORMER_SUPERVISOR", "STUDENT"]),
  supervisor_full_name: z.string().min(1),
});


/**
 * Slice 5 notification payloads (Modules E–H, Step 0 registration).
 * Same rule as Slice 4: summary + deep link only — no document,
 * feedback or discussion content ever enters an email (FR-248).
 */
const slice5ProjectBase = {
  ...slice4NotificationBase,
  project_id: z.uuid(),
  milestone_title: z.string().min(1).max(150),
};

const milestoneDeadlineNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  deadline_utc: z.iso.datetime(),
  institution_timezone: z.string().min(1),
});

const submissionReceivedNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  version_number: z.number().int().positive(),
  is_late: z.boolean(),
});

const submissionReviewDecisionNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  version_number: z.number().int().positive(),
  decision: z.enum(["APPROVED", "REVISIONS_REQUESTED", "REJECTED"]),
});

const discussionEntryNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  entry_type: z.enum(["FORMAL_REVIEW_FEEDBACK", "DISCUSSION_COMMENT"]),
});

const sharedDocumentNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  group_code: z.string().min(1).max(100),
  action: z.enum(["CREATED", "REVISED"]),
  revision_number: z.number().int().positive(),
});

const extensionRequestedNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  requested_new_deadline_utc: z.iso.datetime(),
});

const extensionRecommendationNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  recommendation: z.enum(["RECOMMENDED", "DECLINED"]),
});

const extensionDecisionNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  decision: z.enum(["APPROVED", "REJECTED"]),
  effective_deadline_utc: z.iso.datetime(),
});

const deadlineReminderNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  deadline_utc: z.iso.datetime(),
  institution_timezone: z.string().min(1),
  threshold_hours: z.number().int().positive(),
});

const overdueAlertNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
  deadline_utc: z.iso.datetime(),
  institution_timezone: z.string().min(1),
});

const latePenaltyOverrideNotificationPayloadSchema = z.object({
  ...slice5ProjectBase,
});

/** Slice 6 examination payloads: summary + deep link only (BR-17). */
const examinerNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
});

/** F-55 examiner assessment payload (FR-188/FR-190): no scores/feedback. */
const examinerAssessmentNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  action: z.enum(["SUBMITTED", "EDITED", "REAPPROVAL_REQUIRED"]),
});

/** F-56 supervisor assessment payload (FR-196/FR-197): no scores/feedback. */
const supervisorAssessmentNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  action: z.enum(["SUBMITTED", "EDITED", "REAPPROVAL_REQUIRED"]),
});

/** F-58 consolidation payload (FR-202): no scores/grades/feedback. */
const resultConsolidationNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  action: z.enum(["CONSOLIDATED", "RECALCULATED"]),
});

/** F-57 assessment reminder payload (FR-201): no scores/feedback. */
const assessmentReminderNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  recipient_type: z.enum(["EXAMINER", "SUPERVISOR"]),
  outstanding_count: z.number().int().min(1),
});

/** F-60 publication payload (FR-211): no scores/grades/outcome/feedback. */
const resultPublicationNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
});

/** F-49 defence schedule payload (FR-168): date/time/venue, no instructions. */
const defenceScheduleNotificationPayloadSchema = z.object({
  ...slice4NotificationBase,
  project_id: z.uuid(),
  recipient_kind: z.enum(["STUDENT", "SUPERVISOR", "EXAMINER"]),
  action: z.enum(["SCHEDULED", "RESCHEDULED", "CANCELLED", "COMPLETED"]),
  defence_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start_time_utc: z.iso.datetime(),
  end_time_utc: z.iso.datetime(),
  institution_timezone: z.string().min(1),
  venue_location: z.string().min(3).max(250),
  status: z.enum(["SCHEDULED", "RESCHEDULED", "COMPLETED"]),
});

export interface EmailTemplateRendererOptions {
  cipher: PayloadCipher;
  /** Public base URL of the web client, for deep links (no trailing slash). */
  appBaseUrl: string;
}

export class EmailTemplateRenderer {
  private readonly cipher: PayloadCipher;
  private readonly appBaseUrl: string;

  constructor(options: EmailTemplateRendererOptions) {
    this.cipher = options.cipher;
    this.appBaseUrl = options.appBaseUrl.replace(/\/+$/, "");
  }

  render(event: OutboxEventRecord): RenderedOutboxEmail {
    switch (event.eventType) {
      case AUTH_PASSWORD_RESET_REQUESTED_EVENT:
        return this.renderPasswordReset(event);
      case INSTITUTION_ONBOARDING_INVITATION_EVENT:
        return this.renderOnboardingInvitation(event);
      case PLATFORM_ADMIN_INVITATION_EVENT:
        return this.renderPlatformAdminInvitation(event);
      case INSTITUTIONAL_USER_INVITATION_EVENT:
        return this.renderInstitutionalUserInvitation(event);
      case SUBSCRIPTION_STATUS_CHANGED_EVENT:
        return this.renderSubscriptionStatusChanged(event);
      case COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT:
        return this.renderCoordinatorAppointmentNotification(event);
      case COHORT_REGISTRATION_NOTIFICATION_EVENT:
        return this.renderCohortRegistrationNotification(event);
      case PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT:
        return this.renderProjectGroupAssignmentNotification(event);
      case PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT:
        return this.renderProjectGroupSubmitterNotification(event);
      case PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT:
        return this.renderProjectGroupMembershipNotification(event);
      case TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT:
        return this.renderTopicProposalSubmittedNotification(event);
      case TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT:
        return this.renderTopicProposalDecisionNotification(event);
      case TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT:
        return this.renderTopicAlternativeResponseNotification(event);
      case SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT:
        return this.renderSupervisorAssignmentNotification(event);
      case SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT:
        return this.renderSupervisorReassignmentNotification(event);
      case MILESTONE_DEADLINE_NOTIFICATION_EVENT:
        return this.renderMilestoneDeadlineNotification(event);
      case SUBMISSION_RECEIVED_NOTIFICATION_EVENT:
        return this.renderSubmissionReceivedNotification(event);
      case SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT:
        return this.renderSubmissionReviewDecisionNotification(event);
      case DISCUSSION_ENTRY_NOTIFICATION_EVENT:
        return this.renderDiscussionEntryNotification(event);
      case SHARED_DOCUMENT_NOTIFICATION_EVENT:
        return this.renderSharedDocumentNotification(event);
      case EXTENSION_REQUESTED_NOTIFICATION_EVENT:
        return this.renderExtensionRequestedNotification(event);
      case EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT:
        return this.renderExtensionRecommendationNotification(event);
      case EXTENSION_DECISION_NOTIFICATION_EVENT:
        return this.renderExtensionDecisionNotification(event);
      case DEADLINE_REMINDER_NOTIFICATION_EVENT:
        return this.renderDeadlineReminderNotification(event);
      case OVERDUE_ALERT_NOTIFICATION_EVENT:
        return this.renderOverdueAlertNotification(event);
      case LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT:
        return this.renderLatePenaltyOverrideNotification(event);
      case EXAMINER_APPOINTMENT_NOTIFICATION_EVENT:
        return this.renderExaminerAppointmentNotification(event);
      case EXAMINER_REMOVAL_NOTIFICATION_EVENT:
        return this.renderExaminerRemovalNotification(event);
      case DEFENCE_SCHEDULE_NOTIFICATION_EVENT:
        return this.renderDefenceScheduleNotification(event);
      case EXAMINER_ASSESSMENT_NOTIFICATION_EVENT:
        return this.renderExaminerAssessmentNotification(event);
      case SUPERVISOR_ASSESSMENT_NOTIFICATION_EVENT:
        return this.renderSupervisorAssessmentNotification(event);
      case RESULT_CONSOLIDATION_NOTIFICATION_EVENT:
        return this.renderResultConsolidationNotification(event);
      case ASSESSMENT_REMINDER_NOTIFICATION_EVENT:
        return this.renderAssessmentReminderNotification(event);
      case RESULT_PUBLICATION_NOTIFICATION_EVENT:
        return this.renderResultPublicationNotification(event);
      default:
        throw new UnknownOutboxEventTypeError(event.eventType);
    }
  }

  private renderPasswordReset(event: OutboxEventRecord): RenderedOutboxEmail {
    const parsed = passwordResetPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data;

    // The envelope AAD binds the token to this account and event type; the
    // producer encrypted it with exactly this pair (prisma-account.repository).
    const token = this.cipher.decrypt(
      payload.token_encrypted,
      `${event.aggregateId}|${event.eventType}`,
    );
    const resetUrl = `${this.appBaseUrl}/reset-password?token=${encodeURIComponent(token)}`;
    const expiresAt = new Date(payload.expires_at_utc).toUTCString();

    return {
      to: payload.email,
      subject: "[Clario] Reset your password",
      text: [
        `Hello ${payload.full_name},`,
        "",
        "We received a request to reset your Clario password.",
        `Open this link to choose a new password (valid until ${expiresAt}):`,
        resetUrl,
        "",
        "If you did not request this, you can ignore this email — your password will not change.",
      ].join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: null,
    };
  }

  private renderOnboardingInvitation(event: OutboxEventRecord): RenderedOutboxEmail {
    const parsed = onboardingInvitationPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data;

    // The envelope AAD binds the token to the invited user and event type;
    // the F-01 producer encrypted it with exactly this pair
    // (institution.service.ts).
    const token = this.cipher.decrypt(
      payload.token_encrypted,
      `${event.aggregateId}|${event.eventType}`,
    );
    const activateUrl = `${this.appBaseUrl}/activate?token=${encodeURIComponent(token)}`;
    const expiresAt = new Date(payload.expires_at_utc).toUTCString();

    return {
      to: payload.email,
      subject: "[Clario] Activate your institutional admin account",
      text: [
        `Hello ${payload.full_name},`,
        "",
        "Your institution has been registered on Clario, and you have been",
        "invited as its initial Institutional Admin.",
        `Open this link to activate your account and choose a password (valid until ${expiresAt}):`,
        activateUrl,
        "",
        "If you were not expecting this invitation, you can ignore this email.",
      ].join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: null,
    };
  }

  private renderPlatformAdminInvitation(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const parsed = platformAdminInvitationPayloadSchema.safeParse(
      event.payload,
    );
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data;

    // Same AAD binding as the other invitation producers: user + event type.
    const token = this.cipher.decrypt(
      payload.token_encrypted,
      `${event.aggregateId}|${event.eventType}`,
    );
    const activateUrl = `${this.appBaseUrl}/activate?token=${encodeURIComponent(token)}`;
    const expiresAt = new Date(payload.expires_at_utc).toUTCString();
    const intro =
      payload.invitation_kind === "BOOTSTRAP"
        ? "You have been provisioned as the first Platform Admin for Clario."
        : "You have been invited as a Platform Admin for Clario.";

    return {
      to: payload.email,
      subject: "[Clario] Activate your platform admin account",
      text: [
        `Hello ${payload.full_name},`,
        "",
        intro,
        "Platform Admin accounts require multi-factor authentication: after",
        "activating and signing in, you will be asked to enrol an",
        "authenticator before the platform console unlocks.",
        `Open this link to activate your account and choose a password (valid until ${expiresAt}):`,
        activateUrl,
        "",
        "If you were not expecting this invitation, you can ignore this email.",
      ].join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: null,
    };
  }

  private renderInstitutionalUserInvitation(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const parsed = institutionalUserInvitationPayloadSchema.safeParse(
      event.payload,
    );
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data;

    // Same AAD binding as the other invitation producers: user + event type.
    const token = this.cipher.decrypt(
      payload.token_encrypted,
      `${event.aggregateId}|${event.eventType}`,
    );
    const activateUrl = `${this.appBaseUrl}/activate?token=${encodeURIComponent(token)}`;
    const expiresAt = new Date(payload.expires_at_utc).toUTCString();
    const lines = [
      `Hello ${payload.full_name},`,
      "",
      `You have been invited to join ${payload.institution_name} on Clario.`,
    ];
    if (payload.mfa_required) {
      lines.push(
        "Your role requires multi-factor authentication: after activating",
        "and signing in, you will be asked to enrol an authenticator",
        "before the console unlocks.",
      );
    }
    lines.push(
      `Open this link to activate your account and choose a password (valid until ${expiresAt}):`,
      activateUrl,
      "",
      "If you were not expecting this invitation, you can ignore this email.",
    );

    return {
      to: payload.email,
      subject: `[Clario] Activate your ${payload.institution_name} account`,
      text: lines.join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: null,
    };
  }

  private renderSubscriptionStatusChanged(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const parsed = subscriptionStatusChangedPayloadSchema.safeParse(
      event.payload,
    );
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data;
    const lines = [
      `Hello ${payload.billing_legal_name},`,
      "",
      `The Clario subscription for ${payload.institution_name} ` +
        `(${payload.plan_name}) is now ${payload.new_status}.`,
    ];
    if (payload.current_period_end_utc !== null) {
      lines.push(
        `Current period ends: ${new Date(payload.current_period_end_utc).toUTCString()}.`,
      );
    }
    if (
      payload.new_status === "GRACE_PERIOD" &&
      payload.grace_period_end_utc !== null
    ) {
      lines.push(
        `Grace period ends: ${new Date(payload.grace_period_end_utc).toUTCString()}. ` +
          "Please renew before then to avoid access restrictions.",
      );
    }
    if (payload.new_status === "EXPIRED") {
      lines.push(
        "Write access is now restricted; reads and billing remain available. " +
          "Please renew to restore full access.",
      );
    }
    lines.push("", `Manage billing: ${this.appBaseUrl}/institution/billing`);
    return {
      to: payload.email,
      subject: `[Clario] Subscription ${payload.new_status} — ${payload.institution_name}`,
      text: lines.join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: "/institution/billing",
    };
  }

  private renderCoordinatorAppointmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const parsed =
      coordinatorAppointmentNotificationPayloadSchema.safeParse(event.payload);
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    const payload = parsed.data;
    return {
      to: payload.email,
      subject: `[Clario] Coordinator appointment — ${payload.programme_code} (${payload.academic_session_label})`,
      text: [
        `Hello ${payload.full_name},`,
        "",
        `You have been appointed Project Coordinator for ${payload.programme_name} (${payload.programme_code}) in the ${payload.academic_session_label} academic session at ${payload.institution_name}.`,
        "Your coordinator access is limited to that programme and session.",
        "Coordinator accounts require multi-factor authentication: if you have",
        "not enrolled an authenticator yet, you will be asked to do so at",
        "your next sign-in before the coordinator console unlocks.",
        "",
        `Open Clario: ${this.appBaseUrl}/coordinator`,
      ].join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: "/coordinator",
    };
  }

  // -------------------------------------------------------------------------
  // Slice 4 notifications (Modules C/D). Summary + deep link only (FR-248):
  // no topic title, feedback or other confidential content in any body.
  // -------------------------------------------------------------------------

  private parseSlice4Payload<T>(
    schema: z.ZodType<T>,
    event: OutboxEventRecord,
  ): T {
    const parsed = schema.safeParse(event.payload);
    if (!parsed.success) {
      throw new OutboxPayloadValidationError(
        event.eventType,
        parsed.error.issues
          .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
          .join("; "),
      );
    }
    return parsed.data;
  }

  private slice4Message(
    event: OutboxEventRecord,
    payload: {
      email: string;
      full_name: string;
      institution_name: string;
      programme_name: string;
      programme_code: string;
      academic_session_label: string;
      deep_link_path?: string;
    },
    subject: string,
    lines: string[],
  ): RenderedOutboxEmail {
    return {
      to: payload.email,
      subject,
      text: [
        `Hello ${payload.full_name},`,
        "",
        ...lines,
        "",
        `Programme: ${payload.programme_name} (${payload.programme_code}), ${payload.academic_session_label} academic session, ${payload.institution_name}.`,
        `Open Clario: ${this.appBaseUrl}${payload.deep_link_path ?? "/"}`,
      ].join("\n"),
      idempotencyKey: event.id,
      eventType: event.eventType,
      deepLinkPath: payload.deep_link_path ?? "/",
    };
  }

  private renderCohortRegistrationNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      cohortRegistrationNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Project cohort registration — ${payload.programme_code} (${payload.academic_session_label})`,
      [
        `You have been registered in the final-year project cohort with matriculation number ${payload.matriculation_number}.`,
        "Sign in to Clario to see your project workspace once allocation begins.",
      ],
    );
  }

  private renderProjectGroupAssignmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      projectGroupAssignmentNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Project group assignment — ${payload.group_code}`,
      [
        `You have been assigned to project group ${payload.group_code}.`,
        "Sign in to Clario to view your group roster.",
      ],
    );
  }

  private renderProjectGroupSubmitterNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      projectGroupSubmitterNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Group submitter update — ${payload.group_code}`,
      payload.is_designated_submitter
        ? [
            `You are now the designated submitter for project group ${payload.group_code}.`,
            "Formal group submissions (topic proposals and milestone submissions) are made through your account.",
          ]
        : [
            `You are no longer the designated submitter for project group ${payload.group_code}.`,
            "Another group member now makes formal group submissions.",
          ],
    );
  }

  private renderProjectGroupMembershipNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      projectGroupMembershipNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Group membership update — ${payload.group_code}`,
      payload.change_kind === "ADDED"
        ? [`You have been added to project group ${payload.group_code}.`]
        : [`You have been removed from project group ${payload.group_code}.`],
    );
  }

  private renderTopicProposalSubmittedNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      topicProposalSubmittedNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Topic proposal submitted — ${payload.programme_code} (${payload.academic_session_label})`,
      [
        "A project topic proposal has been submitted and is awaiting supervisor assignment or review.",
        "Sign in to Clario to view it; proposal content is not included in email.",
      ],
    );
  }

  private renderTopicProposalDecisionNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      topicProposalDecisionNotificationPayloadSchema,
      event,
    );
    const outcome =
      payload.decision === "APPROVE"
        ? "approved"
        : payload.decision === "REJECT"
          ? "rejected — please review the feedback and submit a revised proposal"
          : "reviewed with an alternative topic suggested — please accept or decline it";
    return this.slice4Message(
      event,
      payload,
      `[Clario] Topic proposal decision — ${payload.programme_code} (${payload.academic_session_label})`,
      [
        `Your project topic proposal has been ${outcome}.`,
        "Sign in to Clario for the full decision; feedback is not included in email.",
      ],
    );
  }

  private renderTopicAlternativeResponseNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      topicAlternativeResponseNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Alternative topic response — ${payload.programme_code} (${payload.academic_session_label})`,
      [
        payload.response === "ACCEPT"
          ? "The student/group accepted the suggested alternative topic; a revised proposal now awaits your final sign-off."
          : "The student/group declined the suggested alternative topic and will submit a revised proposal.",
        "Sign in to Clario to continue the review.",
      ],
    );
  }

  private renderSupervisorAssignmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      supervisorAssignmentNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Supervisor assignment — ${payload.programme_code} (${payload.academic_session_label})`,
      payload.recipient_kind === "SUPERVISOR"
        ? [
            "You have been assigned to supervise a final-year project.",
            "Sign in to Clario to review the submitted topic proposal.",
          ]
        : [
            `${payload.supervisor_full_name} has been assigned as your project supervisor.`,
            "Sign in to Clario to see your supervision workspace.",
          ],
    );
  }

  private renderSupervisorReassignmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      supervisorReassignmentNotificationPayloadSchema,
      event,
    );
    const lines =
      payload.recipient_kind === "NEW_SUPERVISOR"
        ? [
            "You have been assigned to supervise a final-year project following a supervisor reassignment.",
            "Sign in to Clario for the full project history.",
          ]
        : payload.recipient_kind === "FORMER_SUPERVISOR"
          ? [
              "Supervision of a project previously assigned to you has been reassigned to another supervisor.",
              "Your access to that project has ended; its history is preserved.",
            ]
          : [
              `Your project supervisor has changed to ${payload.supervisor_full_name}.`,
              "Sign in to Clario to see your supervision workspace.",
            ];
    return this.slice4Message(
      event,
      payload,
      `[Clario] Supervisor reassignment — ${payload.programme_code} (${payload.academic_session_label})`,
      lines,
    );
  }

  // -------------------------------------------------------------------------
  // Slice 5 notifications (Modules E–H). Summary + deep link only
  // (FR-248): no document/feedback/discussion content in any body.
  // -------------------------------------------------------------------------

  private formatDeadline(utc: string, timezone: string): string {
    return `${new Intl.DateTimeFormat("en-GB", {
      dateStyle: "full",
      timeStyle: "short",
      timeZone: timezone,
    }).format(new Date(utc))} (${timezone})`;
  }

  private renderMilestoneDeadlineNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      milestoneDeadlineNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Milestone deadline — ${payload.milestone_title}`,
      [
        `The deadline for "${payload.milestone_title}" is ${this.formatDeadline(payload.deadline_utc, payload.institution_timezone)}.`,
        "Sign in to Clario to view the milestone requirements.",
      ],
    );
  }

  private renderSubmissionReceivedNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      submissionReceivedNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Submission received — ${payload.milestone_title}`,
      [
        `Version ${String(payload.version_number)} of "${payload.milestone_title}" has been submitted${payload.is_late ? " (recorded late)" : ""} and awaits your review.`,
        "Sign in to Clario to review it; document content is not included in email.",
      ],
    );
  }

  private renderSubmissionReviewDecisionNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      submissionReviewDecisionNotificationPayloadSchema,
      event,
    );
    const outcome =
      payload.decision === "APPROVED"
        ? "approved"
        : payload.decision === "REVISIONS_REQUESTED"
          ? "reviewed — revisions have been requested"
          : "rejected — please review the feedback";
    return this.slice4Message(
      event,
      payload,
      `[Clario] Submission review — ${payload.milestone_title}`,
      [
        `Version ${String(payload.version_number)} of "${payload.milestone_title}" has been ${outcome}.`,
        "Sign in to Clario for the full feedback; it is not included in email.",
      ],
    );
  }

  private renderDiscussionEntryNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      discussionEntryNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] New ${payload.entry_type === "FORMAL_REVIEW_FEEDBACK" ? "feedback" : "comment"} — ${payload.milestone_title}`,
      [
        `A new ${payload.entry_type === "FORMAL_REVIEW_FEEDBACK" ? "formal feedback entry" : "discussion comment"} was posted on "${payload.milestone_title}".`,
        "Sign in to Clario to read it; content is not included in email.",
      ],
    );
  }

  private renderSharedDocumentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      sharedDocumentNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Shared document ${payload.action === "CREATED" ? "uploaded" : "revised"} — ${payload.group_code}`,
      [
        `A shared working document in group ${payload.group_code} was ${payload.action === "CREATED" ? "uploaded" : "revised"} (revision ${String(payload.revision_number)}). This is a working draft, not a formal submission.`,
        "Sign in to Clario to view it; document content is not included in email.",
      ],
    );
  }

  private renderExtensionRequestedNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      extensionRequestedNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Extension requested — ${payload.milestone_title}`,
      [
        `A deadline extension for "${payload.milestone_title}" has been requested, to ${new Date(payload.requested_new_deadline_utc).toUTCString()}.`,
        "Sign in to Clario to recommend or decline it.",
      ],
    );
  }

  private renderExtensionRecommendationNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      extensionRecommendationNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Extension ${payload.recommendation === "RECOMMENDED" ? "recommended" : "declined"} — ${payload.milestone_title}`,
      [
        payload.recommendation === "RECOMMENDED"
          ? `The supervisor has recommended the extension for "${payload.milestone_title}"; it now awaits the coordinator's decision.`
          : `The supervisor has declined to recommend the extension for "${payload.milestone_title}".`,
        "Sign in to Clario for details.",
      ],
    );
  }

  private renderExtensionDecisionNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      extensionDecisionNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Extension ${payload.decision === "APPROVED" ? "approved" : "rejected"} — ${payload.milestone_title}`,
      [
        payload.decision === "APPROVED"
          ? `The extension for "${payload.milestone_title}" was approved. The effective deadline is now ${new Date(payload.effective_deadline_utc).toUTCString()}.`
          : `The extension for "${payload.milestone_title}" was rejected. The effective deadline remains ${new Date(payload.effective_deadline_utc).toUTCString()}.`,
        "Sign in to Clario for details.",
      ],
    );
  }

  private renderDeadlineReminderNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      deadlineReminderNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Deadline reminder — ${payload.milestone_title}`,
      [
        `"${payload.milestone_title}" is due ${this.formatDeadline(payload.deadline_utc, payload.institution_timezone)}.`,
        "Sign in to Clario to submit before the deadline.",
      ],
    );
  }

  private renderOverdueAlertNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      overdueAlertNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Overdue — ${payload.milestone_title}`,
      [
        `"${payload.milestone_title}" passed its deadline of ${this.formatDeadline(payload.deadline_utc, payload.institution_timezone)} without a formal submission.`,
        "Sign in to Clario to follow up.",
      ],
    );
  }

  private renderLatePenaltyOverrideNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      latePenaltyOverrideNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      `[Clario] Late penalty updated — ${payload.milestone_title}`,
      [
        `The late penalty for "${payload.milestone_title}" has been reviewed and updated by the coordinator.`,
        "Sign in to Clario to see the effective penalty.",
      ],
    );
  }

  private renderExaminerAppointmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      examinerNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      "[Clario] Examiner appointment",
      [
        "You have been appointed as an examiner for a final-year project.",
        "Sign in to Clario to see your assigned examination work.",
      ],
    );
  }

  private renderExaminerRemovalNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      examinerNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      "[Clario] Examiner appointment removed",
      [
        "Your examiner appointment for a final-year project has been removed by the coordinator.",
        "Sign in to Clario to see your current assigned examination work.",
      ],
    );
  }

  private renderDefenceScheduleNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      defenceScheduleNotificationPayloadSchema,
      event,
    );
    const when = `${this.formatDeadline(payload.start_time_utc, payload.institution_timezone)} to ${this.formatDeadline(payload.end_time_utc, payload.institution_timezone)}`;
    const headline = {
      SCHEDULED: "Your project defence has been scheduled.",
      RESCHEDULED: "Your project defence has been rescheduled.",
      CANCELLED: "Your project defence schedule has been cancelled.",
      COMPLETED: "Your project defence has been marked completed.",
    }[payload.action];
    const subject = {
      SCHEDULED: "[Clario] Defence scheduled",
      RESCHEDULED: "[Clario] Defence rescheduled",
      CANCELLED: "[Clario] Defence schedule cancelled",
      COMPLETED: "[Clario] Defence completed",
    }[payload.action];
    return this.slice4Message(event, payload, subject, [
      headline,
      `Date: ${payload.defence_date}. Time: ${when}. Venue: ${payload.venue_location}.`,
      "Sign in to Clario to see the defence schedule and any instructions.",
    ]);
  }

  private renderExaminerAssessmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      examinerAssessmentNotificationPayloadSchema,
      event,
    );
    const headline = {
      SUBMITTED:
        "An examiner has submitted their assessment for a project in your programme.",
      EDITED:
        "An examiner has edited their submitted assessment for a project in your programme.",
      REAPPROVAL_REQUIRED:
        "An examiner edited a submitted assessment after result approval; the project now requires coordinator re-approval before publication.",
    }[payload.action];
    return this.slice4Message(
      event,
      payload,
      payload.action === "REAPPROVAL_REQUIRED"
        ? "[Clario] Examiner assessment edited — re-approval required"
        : "[Clario] Examiner assessment submitted",
      [
        headline,
        "Sign in to Clario to review assessment completion for the project.",
      ],
    );
  }
  private renderSupervisorAssessmentNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      supervisorAssessmentNotificationPayloadSchema,
      event,
    );
    const headline = {
      SUBMITTED:
        "A supervisor has submitted a student performance assessment for a project in your programme.",
      EDITED:
        "A supervisor has edited a submitted student performance assessment for a project in your programme.",
      REAPPROVAL_REQUIRED:
        "A supervisor edited a submitted student performance assessment after result approval; the project now requires coordinator re-approval before publication.",
    }[payload.action];
    return this.slice4Message(
      event,
      payload,
      payload.action === "REAPPROVAL_REQUIRED"
        ? "[Clario] Supervisor assessment edited — re-approval required"
        : "[Clario] Supervisor assessment submitted",
      [
        headline,
        "Sign in to Clario to review assessment completion for the project.",
      ],
    );
  }

  private renderResultConsolidationNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      resultConsolidationNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      "[Clario] Project results consolidated — ready for review",
      [
        payload.action === "RECALCULATED"
          ? "Consolidated results for a project in your programme were recalculated and await coordinator review."
          : "All required assessments for a project in your programme are submitted and its results have been consolidated for coordinator review.",
        "Sign in to Clario to review the consolidated result sheet.",
      ],
    );
  }

  private renderAssessmentReminderNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      assessmentReminderNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      "[Clario] Reminder: outstanding project assessment",
      [
        payload.recipient_type === "EXAMINER"
          ? "You have an outstanding examiner assessment for a project assigned to you."
          : `You have ${String(payload.outstanding_count)} outstanding student performance assessment(s) for a project you supervise.`,
        "Sign in to Clario to complete the assessment.",
      ],
    );
  }

  private renderResultPublicationNotification(
    event: OutboxEventRecord,
  ): RenderedOutboxEmail {
    const payload = this.parseSlice4Payload(
      resultPublicationNotificationPayloadSchema,
      event,
    );
    return this.slice4Message(
      event,
      payload,
      "[Clario] Your project result has been published",
      [
        "Your final-year project result has been published.",
        "Sign in to Clario to view your private result breakdown and completion status.",
      ],
    );
  }
}
