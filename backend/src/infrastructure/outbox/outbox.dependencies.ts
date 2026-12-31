import { env } from "../../config/env.js";
import { baseLogger } from "../logging/logger.js";
import { PayloadCipher } from "../security/payload-cipher.js";
import { LogEmailSender, type EmailSender } from "./email-sender.js";
import { EmailTemplateRenderer } from "./email-templates.js";
import { OutboxRelay, PrismaOutboxEventStore } from "./outbox-relay.js";

/**
 * Production wiring of the F-71 outbox relay for the worker process.
 *
 * `EMAIL_TRANSPORT=log` is the only transport today (rejected in production
 * by the environment schema); the SES adapter replaces `createEmailSender`
 * without touching the relay. The log transport includes email bodies only
 * in development, where the password-reset link must be reachable without a
 * provider — bodies can carry live credentials, so nowhere else.
 */
function createEmailSender(): EmailSender {
  switch (env.EMAIL_TRANSPORT) {
    case "log":
      return new LogEmailSender({
        logger: baseLogger,
        includeBody: env.NODE_ENV === "development",
      });
    case "ses":
      throw new Error(
        "EMAIL_TRANSPORT=ses is not implemented yet; the SES adapter lands with the F-73 dispatch catalogue. Use EMAIL_TRANSPORT=log outside production.",
      );
  }
}

export function createOutboxRelay(): OutboxRelay {
  return new OutboxRelay({
    store: new PrismaOutboxEventStore(),
    renderer: new EmailTemplateRenderer({
      cipher: new PayloadCipher(env.OUTBOX_PAYLOAD_ENCRYPTION_KEY),
      appBaseUrl: env.APP_BASE_URL,
    }),
    emailSender: createEmailSender(),
    logger: baseLogger,
    batchSize: env.OUTBOX_RELAY_BATCH_SIZE,
  });
}
