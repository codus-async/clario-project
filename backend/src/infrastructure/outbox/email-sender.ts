import type { Logger } from "pino";

/**
 * Email delivery port (F-71, FR-246/FR-247).
 *
 * The relay renders a message and hands it to an {@link EmailSender}; the
 * provider behind the port (Amazon SES per implementation defaults §5) is a
 * later adapter. Step 0 ships only the log-only development transport the
 * user approved, selected by `EMAIL_TRANSPORT=log` and rejected in
 * production by the environment schema so a deployment can never silently
 * drop real mail into a log file.
 */
export interface EmailMessage {
  to: string;
  subject: string;
  /** Plain-text body. HTML rendering arrives with the F-73 templates. */
  text: string;
  /**
   * Stable per-event key (the outbox row id). Providers that support
   * idempotent submission must forward it so a relay crash between send and
   * mark-processed cannot deliver the same email twice (FR-257).
   */
  idempotencyKey: string;
  eventType: string;
}

/** Outcome of a successful send, ledgered on the dispatch row (FR-249). */
export interface EmailSendResult {
  /** Provider-assigned message id, or null when the transport has none. */
  providerMessageId: string | null;
}

export interface EmailSender {
  send(message: EmailMessage): Promise<EmailSendResult>;
}

export interface LogEmailSenderOptions {
  logger: Logger;
  /**
   * Include the full body in the log line. Only ever true in development,
   * where the password-reset link has to be reachable without a provider;
   * bodies can carry live credentials, so test/production never log them.
   */
  includeBody: boolean;
}

/**
 * Development transport: records that an email would have been sent instead
 * of sending it. Never logs the body unless explicitly enabled for local
 * development (see {@link LogEmailSenderOptions.includeBody}).
 */
export class LogEmailSender implements EmailSender {
  private readonly logger: Logger;
  private readonly includeBody: boolean;

  constructor(options: LogEmailSenderOptions) {
    this.logger = options.logger;
    this.includeBody = options.includeBody;
  }

  async send(message: EmailMessage): Promise<EmailSendResult> {
    this.logger.info(
      {
        module: "outbox-relay",
        transport: "log",
        to: message.to,
        subject: message.subject,
        eventType: message.eventType,
        idempotencyKey: message.idempotencyKey,
        ...(this.includeBody ? { body: message.text } : {}),
      },
      "Transactional email dispatched via log transport (not delivered)",
    );
    return { providerMessageId: null };
  }
}
