import pino from "pino";
import { describe, expect, it } from "vitest";

import type {
  EmailMessage,
  EmailSender,
  EmailSendResult,
} from "../../../infrastructure/outbox/email-sender.js";
import {
  EmailTemplateRenderer,
  type OutboxEventRecord,
  type RenderedOutboxEmail,
} from "../../../infrastructure/outbox/email-templates.js";
import {
  classifyNotificationEvent,
  NOTIFICATION_CHANNEL_REGISTRY,
} from "../../../infrastructure/outbox/notification-channels.js";
import {
  buildNotificationDispatchPlan,
  notificationDispatchIdempotencyKey,
  truncateNotificationText,
  type NotificationDispatchPlan,
  type NotificationDispatchWriter,
  type ResolvedNotificationRecipient,
} from "../../../infrastructure/outbox/notification-dispatch.js";
import {
  AUTH_PASSWORD_RESET_REQUESTED_EVENT,
  COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
  INSTITUTIONAL_USER_INVITATION_EVENT,
  INSTITUTION_ONBOARDING_INVITATION_EVENT,
  OUTBOX_EVENT_TYPES,
  PLATFORM_ADMIN_INVITATION_EVENT,
  SUBSCRIPTION_STATUS_CHANGED_EVENT,
  TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
} from "../../../infrastructure/outbox/outbox-events.js";
import {
  OutboxRelay,
  type OutboxEventStore,
} from "../../../infrastructure/outbox/outbox-relay.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";

/**
 * Slice 7 Step 0 (F-72/F-73): channel classification registry,
 * dispatch-plan construction (same summary as email, deterministic
 * truncation, credential redaction) and relay wiring. Persistence
 * semantics against real PostgreSQL are pinned in
 * notification-dispatch.integration.test.ts.
 */

const KEY = "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=";
const INSTITUTION_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const SEEDED_CONFIDENTIAL = "SEEDED-CONFIDENTIAL-FEEDBACK-TEXT";
const silentLogger = pino({ level: "silent" });

function coordinatorEvent(
  overrides: Partial<OutboxEventRecord> = {},
): OutboxEventRecord {
  return {
    id: EVENT_ID,
    institutionId: INSTITUTION_ID,
    eventType: COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
    aggregateType: "coordinator_appointment",
    aggregateId: USER_ID,
    payload: {
      institution_id: INSTITUTION_ID,
      institution_name: "Example University",
      email: "adewale@example.edu",
      full_name: "Dr. Adewale",
      programme_name: "B.Sc. Computer Science",
      programme_code: "CSC",
      academic_session_label: "2026/2027",
      // Seeded confidential content a producer must never send; the
      // renderer must not let it reach either channel (FR-248).
      feedback: SEEDED_CONFIDENTIAL,
    },
    createdAt: new Date("2027-01-02T00:00:00.000Z"),
    ...overrides,
  };
}

function renderer(): EmailTemplateRenderer {
  return new EmailTemplateRenderer({
    cipher: new PayloadCipher(KEY),
    appBaseUrl: "https://clario.example.edu",
  });
}

describe("notification channel registry (F-72/F-73, decision 3)", () => {
  it("classifies every existing outbox event type explicitly", () => {
    expect(Object.keys(NOTIFICATION_CHANNEL_REGISTRY).sort()).toEqual(
      [...OUTBOX_EVENT_TYPES].sort(),
    );
    const counts = { IN_APP_AND_EMAIL: 0, EMAIL_ONLY: 0, CREDENTIAL_EMAIL_ONLY: 0 };
    for (const eventType of OUTBOX_EVENT_TYPES) {
      counts[classifyNotificationEvent(eventType)] += 1;
    }
    expect(counts).toEqual({
      IN_APP_AND_EMAIL: 29,
      EMAIL_ONLY: 1,
      CREDENTIAL_EMAIL_ONLY: 4,
    });
  });

  it("credential events are never in-app eligible", () => {
    for (const eventType of [
      AUTH_PASSWORD_RESET_REQUESTED_EVENT,
      INSTITUTION_ONBOARDING_INVITATION_EVENT,
      PLATFORM_ADMIN_INVITATION_EVENT,
      INSTITUTIONAL_USER_INVITATION_EVENT,
    ]) {
      expect(classifyNotificationEvent(eventType)).toBe(
        "CREDENTIAL_EMAIL_ONLY",
      );
    }
    expect(classifyNotificationEvent(SUBSCRIPTION_STATUS_CHANGED_EVENT)).toBe(
      "EMAIL_ONLY",
    );
  });

  it("unknown event types default to email-only (default-deny)", () => {
    expect(classifyNotificationEvent("SOME_FUTURE_EVENT")).toBe("EMAIL_ONLY");
    expect(classifyNotificationEvent("")).toBe("EMAIL_ONLY");
  });
});

describe("buildNotificationDispatchPlan (F-72/F-73)", () => {
  it("in-app title/body come from the same summary render as the email", () => {
    const event = coordinatorEvent();
    const rendered = renderer().render(event);
    const plan = buildNotificationDispatchPlan({
      event,
      rendered,
      recipient: { userId: USER_ID, institutionId: INSTITUTION_ID },
    });

    expect(plan.classification).toBe("IN_APP_AND_EMAIL");
    expect(plan.recipientUserId).toBe(USER_ID);
    expect(plan.inApp?.title).toBe(
      "Coordinator appointment — CSC (2026/2027)",
    );
    expect(plan.inApp?.body).toContain("B.Sc. Computer Science");
    expect(plan.inApp?.body).not.toContain("Open Clario:");
    expect(plan.inApp?.deepLinkPath).toBe("/coordinator");
    // Neither channel carries the seeded confidential string.
    expect(JSON.stringify(plan)).not.toContain(SEEDED_CONFIDENTIAL);
    expect(rendered.text).not.toContain(SEEDED_CONFIDENTIAL);
  });

  it("truncates title to 200 and deep link to 300 deterministically", () => {
    const rendered: RenderedOutboxEmail = {
      to: "adewale@example.edu",
      subject: `[Clario] ${"S".repeat(300)}`,
      text: "Hello,\n\nSummary.\n\nOpen Clario: https://clario.example.edu/x",
      idempotencyKey: EVENT_ID,
      eventType: TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
      deepLinkPath: `/${"a".repeat(400)}`,
    };
    const plan = buildNotificationDispatchPlan({
      event: coordinatorEvent({
        eventType: TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
      }),
      rendered,
      recipient: { userId: USER_ID, institutionId: INSTITUTION_ID },
    });

    expect(plan.inApp?.title).toHaveLength(200);
    expect(plan.inApp?.title).toBe("S".repeat(200));
    expect(plan.inApp?.deepLinkPath).toHaveLength(300);
    expect(plan.inApp?.body).toBe("Hello,\n\nSummary.");
    expect(truncateNotificationText("abc", 200)).toBe("abc");
  });

  it("credential plans have no in-app content and a redacted ledger payload", () => {
    const cipher = new PayloadCipher(KEY);
    const event: OutboxEventRecord = {
      id: EVENT_ID,
      institutionId: INSTITUTION_ID,
      eventType: AUTH_PASSWORD_RESET_REQUESTED_EVENT,
      aggregateType: "user",
      aggregateId: USER_ID,
      payload: {
        email: "ada@example.edu",
        full_name: "Ada Lovelace",
        token_encrypted: cipher.encrypt(
          "raw-single-use-token",
          `${USER_ID}|${AUTH_PASSWORD_RESET_REQUESTED_EVENT}`,
        ),
        expires_at_utc: "2027-01-02T01:00:00.000Z",
      },
      createdAt: new Date("2027-01-02T00:00:00.000Z"),
    };
    const rendered = renderer().render(event);
    expect(rendered.text).toContain("raw-single-use-token");

    const plan = buildNotificationDispatchPlan({
      event,
      rendered,
      recipient: { userId: USER_ID, institutionId: INSTITUTION_ID },
    });
    expect(plan.classification).toBe("CREDENTIAL_EMAIL_ONLY");
    expect(plan.inApp).toBeNull();
    expect(plan.email.payload).toEqual({ to: "ada@example.edu" });
    expect(JSON.stringify(plan)).not.toContain("raw-single-use-token");
  });

  it("unresolvable recipients stay email-only with no in-app content", () => {
    const event = coordinatorEvent();
    const plan = buildNotificationDispatchPlan({
      event,
      rendered: renderer().render(event),
      recipient: null,
    });
    expect(plan.recipientUserId).toBeNull();
    expect(plan.inApp).toBeNull();
  });

  it("idempotency keys are (source event, recipient, channel) (FR-257)", () => {
    expect(notificationDispatchIdempotencyKey(EVENT_ID, USER_ID, "EMAIL")).toBe(
      `${EVENT_ID}:${USER_ID}:EMAIL`,
    );
    expect(notificationDispatchIdempotencyKey(EVENT_ID, USER_ID, "IN_APP")).toBe(
      `${EVENT_ID}:${USER_ID}:IN_APP`,
    );
  });
});

class FakeWriter implements NotificationDispatchWriter {
  readonly delivered: Array<{
    plan: NotificationDispatchPlan;
    providerMessageId: string | null;
  }> = [];
  readonly failures: Array<{
    plan: NotificationDispatchPlan;
    errorMessage: string;
    nextRetryAt: Date;
  }> = [];
  recipient: ResolvedNotificationRecipient | null = {
    userId: USER_ID,
    institutionId: INSTITUTION_ID,
  };

  async resolveRecipient(
    email: string,
  ): Promise<ResolvedNotificationRecipient | null> {
    return email === "adewale@example.edu" ? this.recipient : null;
  }

  async persistDelivered(
    plan: NotificationDispatchPlan,
    providerMessageId: string | null,
  ): Promise<void> {
    this.delivered.push({ plan, providerMessageId });
  }

  async persistEmailFailure(
    plan: NotificationDispatchPlan,
    errorMessage: string,
    nextRetryAt: Date,
  ): Promise<void> {
    this.failures.push({ plan, errorMessage, nextRetryAt });
  }
}

class FakeStore implements OutboxEventStore {
  readonly writer = new FakeWriter();
  processed = false;

  constructor(private readonly event: OutboxEventRecord) {}

  async listUnprocessedIds(): Promise<string[]> {
    return this.processed ? [] : [this.event.id];
  }

  async dispatchAtomically(
    _eventId: string,
    dispatch: (
      event: OutboxEventRecord,
      writer: NotificationDispatchWriter,
    ) => Promise<void>,
  ): Promise<"dispatched" | "skipped"> {
    if (this.processed) {
      return "skipped";
    }
    await dispatch(this.event, this.writer);
    this.processed = true;
    return "dispatched";
  }

  async recordEmailFailure(
    plan: NotificationDispatchPlan,
    errorMessage: string,
    nextRetryAt: Date,
  ): Promise<void> {
    await this.writer.persistEmailFailure(plan, errorMessage, nextRetryAt);
  }
}

class RecordingSender implements EmailSender {
  readonly messages: EmailMessage[] = [];
  failuresRemaining = 0;

  async send(message: EmailMessage): Promise<EmailSendResult> {
    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      throw new Error("email provider unreachable");
    }
    this.messages.push(message);
    return { providerMessageId: "provider-msg-123" };
  }
}

function makeRelay(store: FakeStore, sender: EmailSender, now = () => 0) {
  return new OutboxRelay({
    store,
    renderer: renderer(),
    emailSender: sender,
    logger: silentLogger,
    retryBaseDelayMs: 1_000,
    retryMaxDelayMs: 10_000,
    now,
  });
}

describe("OutboxRelay notification dispatch (F-72/F-73)", () => {
  it("persists the in-app plan and provider message id on success", async () => {
    const store = new FakeStore(coordinatorEvent());
    const sender = new RecordingSender();

    const result = await makeRelay(store, sender).dispatchPending();

    expect(result).toMatchObject({ dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);
    expect(store.writer.delivered).toHaveLength(1);
    expect(store.writer.delivered[0]?.providerMessageId).toBe(
      "provider-msg-123",
    );
    expect(store.writer.delivered[0]?.plan.inApp?.deepLinkPath).toBe(
      "/coordinator",
    );
    expect(store.writer.failures).toHaveLength(0);
  });

  it("ledgers a failed attempt, leaves the event for retry, then delivers once", async () => {
    const store = new FakeStore(coordinatorEvent());
    const sender = new RecordingSender();
    sender.failuresRemaining = 1;
    let now = 0;
    const relay = makeRelay(store, sender, () => now);

    const failed = await relay.dispatchPending();
    expect(failed).toMatchObject({ dispatched: 0, failed: 1 });
    expect(store.processed).toBe(false);
    expect(store.writer.delivered).toHaveLength(0);
    expect(store.writer.failures).toHaveLength(1);
    expect(store.writer.failures[0]?.errorMessage).toContain(
      "email provider unreachable",
    );
    expect(store.writer.failures[0]?.nextRetryAt.getTime()).toBe(1_000);
    expect(store.writer.failures[0]?.plan.inApp).not.toBeNull();

    now = 1_001;
    const retried = await relay.dispatchPending();
    expect(retried).toMatchObject({ dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);
    expect(store.writer.delivered).toHaveLength(1);
    expect(store.processed).toBe(true);
  });

  it("unknown event types send nothing and ledger nothing", async () => {
    const store = new FakeStore(
      coordinatorEvent({ eventType: "SOME_FUTURE_EVENT" }),
    );
    const sender = new RecordingSender();

    const result = await makeRelay(store, sender).dispatchPending();

    expect(result).toMatchObject({ dispatched: 0, failed: 1 });
    expect(sender.messages).toHaveLength(0);
    expect(store.writer.delivered).toHaveLength(0);
    expect(store.writer.failures).toHaveLength(0);
    expect(store.processed).toBe(false);
  });
});
