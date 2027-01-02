import type { Prisma } from "../../generated/prisma/client.js";
import type {
  OutboxEventRecord,
  RenderedOutboxEmail,
} from "./email-templates.js";
import {
  classifyNotificationEvent,
  type NotificationChannelClassification,
} from "./notification-channels.js";

/**
 * Notification generation + dispatch ledger (F-72/F-73, Slice 7
 * Step 0). The relay renders the email exactly as before; this module
 * turns that render into a dispatch plan — an in-app notification
 * (summary + deep link only, FR-248, decision 5: same summary text as
 * the email) plus one `notification_dispatch_jobs` row per channel —
 * and persists it inside the relay's claim transaction, so marking
 * the outbox row processed, creating the in-app row and writing the
 * dispatch ledger commit or roll back together.
 *
 * Zero schema: both tables already exist and neither is under RLS
 * (decision 4). `recipient_user_id` is NOT NULL on both, so a
 * recipient that cannot be resolved to a user (billing address,
 * ambiguous or cross-institution email) stays email-only with no
 * ledger row — there is no user row to attach one to, and the
 * recipient is never guessed (decision 2). The recipient pin is the
 * security boundary for every later read (Step 1).
 *
 * No per-notification audit rows (decision 13): dispatch is system
 * activity, recorded in the dispatch ledger itself.
 */

/** Column limits from the physical schema; truncation is deterministic. */
export const IN_APP_TITLE_MAX_LENGTH = 200;
export const IN_APP_DEEP_LINK_MAX_LENGTH = 300;
const EVENT_TYPE_CODE_MAX_LENGTH = 80;
const TEMPLATE_CODE_MAX_LENGTH = 80;
const DISPATCH_SUBJECT_MAX_LENGTH = 250;
const PROVIDER_MESSAGE_ID_MAX_LENGTH = 150;

/** Truncate to at most `maxLength` characters (code points), never fail. */
export function truncateNotificationText(
  value: string,
  maxLength: number,
): string {
  const characters = Array.from(value);
  return characters.length <= maxLength
    ? value
    : characters.slice(0, maxLength).join("");
}

export interface ResolvedNotificationRecipient {
  userId: string;
  institutionId: string | null;
}

export interface InAppNotificationContent {
  title: string;
  body: string;
  deepLinkPath: string;
}

export interface NotificationDispatchPlan {
  sourceEventId: string;
  /** Event institution, falling back to the recipient's institution. */
  institutionId: string | null;
  eventType: string;
  classification: NotificationChannelClassification;
  recipientUserId: string | null;
  /** Non-null only for in-app-eligible events with a resolved recipient. */
  inApp: InAppNotificationContent | null;
  email: {
    to: string;
    /** Dispatch-ledger subject (truncated to the column limit). */
    subject: string;
    deepLinkPath: string | null;
    /**
     * Ledger payload. Summary render for ordinary mail; for credential
     * mail only the address — the rendered body carries a live token
     * and is never persisted (FR-248, decision 3).
     */
    payload: Record<string, unknown>;
  };
}

/** FR-257 idempotency key: `(source_event_id, recipient, channel)`. */
export function notificationDispatchIdempotencyKey(
  sourceEventId: string,
  recipientUserId: string,
  channel: "EMAIL" | "IN_APP",
): string {
  return `${sourceEventId}:${recipientUserId}:${channel}`;
}

/**
 * In-app title/body from the same summary render as the email
 * (decision 5): title is the subject without the `[Clario]` prefix,
 * body is the email text without its trailing deep-link line (the
 * link travels in `target_deep_link` instead). Credential renders
 * never reach this function — see {@link buildNotificationDispatchPlan}.
 */
function inAppContent(rendered: RenderedOutboxEmail): InAppNotificationContent {
  const title = truncateNotificationText(
    rendered.subject.replace(/^\[Clario\]\s*/, ""),
    IN_APP_TITLE_MAX_LENGTH,
  );
  const lines = rendered.text.split("\n");
  const lastLine = lines[lines.length - 1] ?? "";
  if (
    lastLine.startsWith("Open Clario: ") ||
    lastLine.startsWith("Manage billing: ")
  ) {
    lines.pop();
    if ((lines[lines.length - 1] ?? "") === "") {
      lines.pop();
    }
  }
  return {
    title,
    body: lines.join("\n"),
    deepLinkPath: truncateNotificationText(
      rendered.deepLinkPath ?? "/",
      IN_APP_DEEP_LINK_MAX_LENGTH,
    ),
  };
}

export function buildNotificationDispatchPlan(input: {
  event: OutboxEventRecord;
  rendered: RenderedOutboxEmail;
  recipient: ResolvedNotificationRecipient | null;
}): NotificationDispatchPlan {
  const { event, rendered, recipient } = input;
  const classification = classifyNotificationEvent(event.eventType);
  const credential = classification === "CREDENTIAL_EMAIL_ONLY";
  return {
    sourceEventId: event.id,
    institutionId: event.institutionId ?? recipient?.institutionId ?? null,
    eventType: event.eventType,
    classification,
    recipientUserId: recipient?.userId ?? null,
    inApp:
      classification === "IN_APP_AND_EMAIL" && recipient !== null
        ? inAppContent(rendered)
        : null,
    email: {
      to: rendered.to,
      subject: truncateNotificationText(
        rendered.subject,
        DISPATCH_SUBJECT_MAX_LENGTH,
      ),
      deepLinkPath: rendered.deepLinkPath,
      payload: credential
        ? { to: rendered.to }
        : {
            to: rendered.to,
            subject: rendered.subject,
            text: rendered.text,
            deep_link_path: rendered.deepLinkPath,
          },
    },
  };
}

/**
 * Persistence port used by the relay. The Prisma implementation is
 * bound to the relay's claim transaction for
 * {@link NotificationDispatchWriter.resolveRecipient} and
 * {@link NotificationDispatchWriter.persistDelivered}; failure
 * recording runs after that transaction has rolled back, on the plain
 * client, so a failed send is still ledgered (FR-249) without
 * changing retry behaviour (persisted retry scheduling is Step 2).
 */
export interface NotificationDispatchWriter {
  /**
   * Resolve a payload email to a user (decision 2). Email uniqueness
   * is global at the application level; zero matches, multiple
   * matches, or a match in a different institution than the event's
   * all resolve to `null` — never guessed.
   */
  resolveRecipient(
    email: string,
    institutionId: string | null,
  ): Promise<ResolvedNotificationRecipient | null>;
  /**
   * Persist a successful dispatch: in-app row (when planned) plus
   * per-channel dispatch rows marked DELIVERED. Idempotent on the
   * FR-257 key; a replayed plan creates nothing twice.
   */
  persistDelivered(
    plan: NotificationDispatchPlan,
    providerMessageId: string | null,
  ): Promise<void>;
  /**
   * Ledger a failed email attempt (status RETRY_SCHEDULED, attempt
   * counted, error preserved). Never creates or touches the in-app
   * channel.
   */
  persistEmailFailure(
    plan: NotificationDispatchPlan,
    errorMessage: string,
    nextRetryAt: Date,
  ): Promise<void>;
}

type DispatchClient = Prisma.TransactionClient;

export class PrismaNotificationDispatchWriter
  implements NotificationDispatchWriter
{
  private readonly client: DispatchClient;

  constructor(client: DispatchClient) {
    this.client = client;
  }

  async resolveRecipient(
    email: string,
    institutionId: string | null,
  ): Promise<ResolvedNotificationRecipient | null> {
    // `users.email` is CITEXT, so equality is case-insensitive.
    const matches = await this.client.users.findMany({
      where: { email },
      select: { id: true, institution_id: true },
      take: 2,
    });
    const match = matches[0];
    if (match === undefined || matches.length > 1) {
      return null;
    }
    if (
      institutionId !== null &&
      match.institution_id !== null &&
      match.institution_id !== institutionId
    ) {
      return null;
    }
    return { userId: match.id, institutionId: match.institution_id };
  }

  async persistDelivered(
    plan: NotificationDispatchPlan,
    providerMessageId: string | null,
  ): Promise<void> {
    if (plan.recipientUserId === null) {
      return;
    }
    const recipientUserId = plan.recipientUserId;

    if (plan.inApp !== null) {
      // The IN_APP dispatch row is the exactly-one guard for the
      // in-app row (which has no source-event column of its own):
      // only the attempt that creates the ledger row creates the
      // notification, inside the same transaction.
      const inserted = await this.client.$queryRaw<{ id: string }[]>`
        INSERT INTO notification_dispatch_jobs
          (institution_id, source_event_id, recipient_user_id, channel,
           idempotency_key, template_code, subject, payload_jsonb,
           status, attempt_count)
        VALUES
          (${plan.institutionId}::uuid, ${plan.sourceEventId}::uuid,
           ${recipientUserId}::uuid, 'IN_APP'::notification_channel_enum,
           ${notificationDispatchIdempotencyKey(plan.sourceEventId, recipientUserId, "IN_APP")},
           ${truncateNotificationText(plan.eventType, TEMPLATE_CODE_MAX_LENGTH)},
           ${plan.inApp.title},
           ${JSON.stringify({
             title: plan.inApp.title,
             body: plan.inApp.body,
             deep_link_path: plan.inApp.deepLinkPath,
           })}::jsonb,
           'DELIVERED'::dispatch_status_enum, 1)
        ON CONFLICT (idempotency_key) DO NOTHING
        RETURNING id
      `;
      if (inserted.length > 0) {
        await this.client.in_app_notifications.create({
          data: {
            institution_id: plan.institutionId,
            recipient_user_id: recipientUserId,
            event_type_code: truncateNotificationText(
              plan.eventType,
              EVENT_TYPE_CODE_MAX_LENGTH,
            ),
            title: plan.inApp.title,
            body: plan.inApp.body,
            target_deep_link: plan.inApp.deepLinkPath,
          },
        });
      }
    }

    await this.client.$executeRaw`
      INSERT INTO notification_dispatch_jobs
        (institution_id, source_event_id, recipient_user_id, channel,
         idempotency_key, template_code, subject, payload_jsonb,
         status, attempt_count, provider_message_id)
      VALUES
        (${plan.institutionId}::uuid, ${plan.sourceEventId}::uuid,
         ${recipientUserId}::uuid, 'EMAIL'::notification_channel_enum,
         ${notificationDispatchIdempotencyKey(plan.sourceEventId, recipientUserId, "EMAIL")},
         ${truncateNotificationText(plan.eventType, TEMPLATE_CODE_MAX_LENGTH)},
         ${plan.email.subject},
         ${JSON.stringify(plan.email.payload)}::jsonb,
         'DELIVERED'::dispatch_status_enum, 1,
         ${providerMessageId === null ? null : truncateNotificationText(providerMessageId, PROVIDER_MESSAGE_ID_MAX_LENGTH)})
      ON CONFLICT (idempotency_key) DO UPDATE SET
        status = 'DELIVERED'::dispatch_status_enum,
        attempt_count = notification_dispatch_jobs.attempt_count + 1,
        provider_message_id = EXCLUDED.provider_message_id,
        next_retry_at = NULL,
        last_error_message = NULL,
        subject = EXCLUDED.subject,
        payload_jsonb = EXCLUDED.payload_jsonb,
        updated_at = now()
    `;
  }

  async persistEmailFailure(
    plan: NotificationDispatchPlan,
    errorMessage: string,
    nextRetryAt: Date,
  ): Promise<void> {
    if (plan.recipientUserId === null) {
      return;
    }
    const recipientUserId = plan.recipientUserId;
    await this.client.$executeRaw`
      INSERT INTO notification_dispatch_jobs
        (institution_id, source_event_id, recipient_user_id, channel,
         idempotency_key, template_code, subject, payload_jsonb,
         status, attempt_count, next_retry_at, last_error_message)
      VALUES
        (${plan.institutionId}::uuid, ${plan.sourceEventId}::uuid,
         ${recipientUserId}::uuid, 'EMAIL'::notification_channel_enum,
         ${notificationDispatchIdempotencyKey(plan.sourceEventId, recipientUserId, "EMAIL")},
         ${truncateNotificationText(plan.eventType, TEMPLATE_CODE_MAX_LENGTH)},
         ${plan.email.subject},
         ${JSON.stringify(plan.email.payload)}::jsonb,
         'RETRY_SCHEDULED'::dispatch_status_enum, 1,
         ${nextRetryAt}, ${errorMessage})
      ON CONFLICT (idempotency_key) DO UPDATE SET
        status = 'RETRY_SCHEDULED'::dispatch_status_enum,
        attempt_count = notification_dispatch_jobs.attempt_count + 1,
        next_retry_at = EXCLUDED.next_retry_at,
        last_error_message = EXCLUDED.last_error_message,
        subject = EXCLUDED.subject,
        payload_jsonb = EXCLUDED.payload_jsonb,
        updated_at = now()
    `;
  }
}
