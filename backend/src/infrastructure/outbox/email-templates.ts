import { z } from "zod";

import type { PayloadCipher } from "../security/payload-cipher.js";
import type { EmailMessage } from "./email-sender.js";
import {
  AUTH_PASSWORD_RESET_REQUESTED_EVENT,
  COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
  INSTITUTION_ONBOARDING_INVITATION_EVENT,
  INSTITUTIONAL_USER_INVITATION_EVENT,
  PLATFORM_ADMIN_INVITATION_EVENT,
  SUBSCRIPTION_STATUS_CHANGED_EVENT,
} from "./outbox-events.js";

/**
 * Rendering of outbox events into transactional emails (F-71).
 *
 * Only the event types producers actually emit are registered here — today
 * that is the F-64 password-reset request, the F-01 institution onboarding
 * invitation, the F-05 platform-admin invitation, the F-13 institutional
 * user invitation, the F-03/F-04 subscription status notification and the
 * F-15 coordinator appointment notification. An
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
}
