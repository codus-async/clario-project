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

  render(event: OutboxEventRecord): EmailMessage {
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
      default:
        throw new UnknownOutboxEventTypeError(event.eventType);
    }
  }

  private renderPasswordReset(event: OutboxEventRecord): EmailMessage {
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
    };
  }

  private renderOnboardingInvitation(event: OutboxEventRecord): EmailMessage {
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
    };
  }

  private renderPlatformAdminInvitation(
    event: OutboxEventRecord,
  ): EmailMessage {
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
    };
  }

  private renderInstitutionalUserInvitation(
    event: OutboxEventRecord,
  ): EmailMessage {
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
    };
  }

  private renderSubscriptionStatusChanged(
    event: OutboxEventRecord,
  ): EmailMessage {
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
    };
  }

  private renderCoordinatorAppointmentNotification(
    event: OutboxEventRecord,
  ): EmailMessage {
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
  ): EmailMessage {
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
    };
  }

  private renderCohortRegistrationNotification(
    event: OutboxEventRecord,
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
  ): EmailMessage {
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
}
