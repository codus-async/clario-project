import { z } from "zod";

import type { PayloadCipher } from "../security/payload-cipher.js";
import type { EmailMessage } from "./email-sender.js";
import { AUTH_PASSWORD_RESET_REQUESTED_EVENT } from "./outbox-events.js";

/**
 * Rendering of outbox events into transactional emails (F-71).
 *
 * Only the event types producers actually emit are registered here — today
 * that is the F-64 password-reset request. An unregistered event type is a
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
}
