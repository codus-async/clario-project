import pino from "pino";
import { describe, expect, it } from "vitest";

import {
  LogEmailSender,
  type EmailMessage,
  type EmailSender,
  type EmailSendResult,
} from "../../../infrastructure/outbox/email-sender.js";
import type {
  NotificationDispatchPlan,
  NotificationDispatchWriter,
  ResolvedNotificationRecipient,
} from "../../../infrastructure/outbox/notification-dispatch.js";
import {
  EmailTemplateRenderer,
  UnknownOutboxEventTypeError,
  type OutboxEventRecord,
} from "../../../infrastructure/outbox/email-templates.js";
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
} from "../../../infrastructure/outbox/outbox-events.js";
import {
  OutboxRelay,
  type OutboxEventStore,
} from "../../../infrastructure/outbox/outbox-relay.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";

const KEY = "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=";
const USER_ID = "22222222-2222-4222-8222-222222222222";
const EVENT_ID = "55555555-5555-4555-8555-555555555555";
const RAW_TOKEN = "raw-single-use-reset-token";

const silentLogger = pino({ level: "silent" });

function passwordResetEvent(
  overrides: Partial<OutboxEventRecord> = {},
): OutboxEventRecord {
  const cipher = new PayloadCipher(KEY);
  return {
    id: EVENT_ID,
    institutionId: "11111111-1111-4111-8111-111111111111",
    eventType: AUTH_PASSWORD_RESET_REQUESTED_EVENT,
    aggregateType: "user",
    aggregateId: USER_ID,
    payload: {
      email: "ada@example.edu",
      full_name: "Ada Lovelace",
      token_encrypted: cipher.encrypt(
        RAW_TOKEN,
        `${USER_ID}|${AUTH_PASSWORD_RESET_REQUESTED_EVENT}`,
      ),
      expires_at_utc: "2026-12-31T15:00:00.000Z",
    },
    createdAt: new Date("2026-12-31T14:30:00.000Z"),
    ...overrides,
  };
}

function onboardingInvitationEvent(
  overrides: Partial<OutboxEventRecord> = {},
): OutboxEventRecord {
  const cipher = new PayloadCipher(KEY);
  return {
    id: EVENT_ID,
    institutionId: "11111111-1111-4111-8111-111111111111",
    eventType: INSTITUTION_ONBOARDING_INVITATION_EVENT,
    aggregateType: "user",
    aggregateId: USER_ID,
    payload: {
      institution_id: "11111111-1111-4111-8111-111111111111",
      email: "ict-admin@example.edu",
      full_name: "Ada Lovelace",
      token_encrypted: cipher.encrypt(
        RAW_TOKEN,
        `${USER_ID}|${INSTITUTION_ONBOARDING_INVITATION_EVENT}`,
      ),
      expires_at_utc: "2026-12-31T15:00:00.000Z",
    },
    createdAt: new Date("2026-12-31T14:30:00.000Z"),
    ...overrides,
  };
}

interface StoredEvent {
  record: OutboxEventRecord;
  processed: boolean;
  payloadPurged: boolean;
}

/**
 * In-memory store with the Prisma store's contract: dispatch runs against
 * the unprocessed event, and only a successful dispatch marks it processed
 * and purges the payload. A throwing dispatch persists nothing.
 */
class FakeOutboxStore implements OutboxEventStore {
  readonly events = new Map<string, StoredEvent>();

  add(record: OutboxEventRecord): void {
    this.events.set(record.id, {
      record,
      processed: false,
      payloadPurged: false,
    });
  }

  async listUnprocessedIds(limit: number): Promise<string[]> {
    return [...this.events.values()]
      .filter((event) => !event.processed)
      .slice(0, limit)
      .map((event) => event.record.id);
  }

  async dispatchAtomically(
    eventId: string,
    dispatch: (
      event: OutboxEventRecord,
      writer: NotificationDispatchWriter,
    ) => Promise<void>,
  ): Promise<"dispatched" | "skipped"> {
    const stored = this.events.get(eventId);
    if (stored === undefined || stored.processed) {
      return "skipped";
    }
    await dispatch(stored.record, {
      // Step 0 dispatch-ledger behaviour is covered in
      // notification-dispatch.test.ts; here no recipient resolves.
      resolveRecipient: async (): Promise<ResolvedNotificationRecipient | null> =>
        null,
      persistDelivered: async (): Promise<void> => undefined,
      persistEmailFailure: async (): Promise<void> => undefined,
    });
    stored.processed = true;
    stored.payloadPurged = true;
    stored.record = { ...stored.record, payload: { purged: true } };
    return "dispatched";
  }

  async recordEmailFailure(
    _plan: NotificationDispatchPlan,
    _errorMessage: string,
    _nextRetryAt: Date,
  ): Promise<void> {
    return undefined;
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
    return { providerMessageId: null };
  }
}

function makeRelay(
  store: FakeOutboxStore,
  sender: EmailSender,
  now: () => number = () => 0,
): OutboxRelay {
  return new OutboxRelay({
    store,
    renderer: new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu/",
    }),
    emailSender: sender,
    logger: silentLogger,
    retryBaseDelayMs: 1_000,
    retryMaxDelayMs: 10_000,
    now,
  });
}

describe("EmailTemplateRenderer (F-71)", () => {
  it("decrypts the reset token and renders a deep link", () => {
    const renderer = new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu/",
    });

    const message = renderer.render(passwordResetEvent());

    expect(message.to).toBe("ada@example.edu");
    expect(message.subject).toContain("[Clario]");
    expect(message.text).toContain(
      `https://clario.example.edu/reset-password?token=${RAW_TOKEN}`,
    );
    expect(message.idempotencyKey).toBe(EVENT_ID);
  });

  it("decrypts the F-01 onboarding invitation token and renders an activation link", () => {
    const renderer = new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu/",
    });

    const message = renderer.render(onboardingInvitationEvent());

    expect(message.to).toBe("ict-admin@example.edu");
    expect(message.subject).toContain("[Clario]");
    expect(message.text).toContain(
      `https://clario.example.edu/activate?token=${encodeURIComponent(RAW_TOKEN)}`,
    );
    expect(message.idempotencyKey).toBe(EVENT_ID);
    expect(message.eventType).toBe(INSTITUTION_ONBOARDING_INVITATION_EVENT);
  });

  it("decrypts the F-05 platform-admin invitation token and renders an activation link", () => {
    const cipher = new PayloadCipher(KEY);
    const renderer = new EmailTemplateRenderer({
      cipher,
      appBaseUrl: "https://clario.example.edu/",
    });

    const message = renderer.render({
      id: EVENT_ID,
      institutionId: null,
      eventType: PLATFORM_ADMIN_INVITATION_EVENT,
      aggregateType: "user",
      aggregateId: USER_ID,
      payload: {
        email: "root@example.edu",
        full_name: "Ada Admin",
        token_encrypted: cipher.encrypt(
          RAW_TOKEN,
          `${USER_ID}|${PLATFORM_ADMIN_INVITATION_EVENT}`,
        ),
        expires_at_utc: "2026-12-31T15:00:00.000Z",
        invitation_kind: "BOOTSTRAP",
      },
      createdAt: new Date("2026-12-31T14:30:00.000Z"),
    });

    expect(message.to).toBe("root@example.edu");
    expect(message.subject).toContain("platform admin");
    expect(message.text).toContain("first Platform Admin");
    expect(message.text).toContain("multi-factor authentication");
    expect(message.text).toContain(
      `https://clario.example.edu/activate?token=${encodeURIComponent(RAW_TOKEN)}`,
    );
    expect(message.eventType).toBe(PLATFORM_ADMIN_INVITATION_EVENT);
  });

  it("decrypts the F-13 institutional user invitation token and renders an activation link", () => {
    const cipher = new PayloadCipher(KEY);
    const renderer = new EmailTemplateRenderer({
      cipher,
      appBaseUrl: "https://clario.example.edu/",
    });

    const message = renderer.render({
      id: EVENT_ID,
      institutionId: "11111111-1111-4111-8111-111111111111",
      eventType: INSTITUTIONAL_USER_INVITATION_EVENT,
      aggregateType: "user",
      aggregateId: USER_ID,
      payload: {
        institution_id: "11111111-1111-4111-8111-111111111111",
        institution_name: "Example University",
        email: "adaeze@example.edu",
        full_name: "Adaeze Okafor",
        token_encrypted: cipher.encrypt(
          RAW_TOKEN,
          `${USER_ID}|${INSTITUTIONAL_USER_INVITATION_EVENT}`,
        ),
        expires_at_utc: "2027-01-04T05:00:00.000Z",
        mfa_required: true,
      },
      createdAt: new Date("2027-01-01T05:00:00.000Z"),
    });

    expect(message.to).toBe("adaeze@example.edu");
    expect(message.subject).toContain("Example University");
    expect(message.text).toContain("multi-factor authentication");
    expect(message.text).toContain(
      `https://clario.example.edu/activate?token=${encodeURIComponent(RAW_TOKEN)}`,
    );
    expect(message.eventType).toBe(INSTITUTIONAL_USER_INVITATION_EVENT);
  });

  it("renders the F-03/F-04 subscription status notification", () => {
    const renderer = new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu/",
    });

    const message = renderer.render({
      id: EVENT_ID,
      institutionId: "11111111-1111-4111-8111-111111111111",
      eventType: SUBSCRIPTION_STATUS_CHANGED_EVENT,
      aggregateType: "institutional_subscription",
      aggregateId: USER_ID,
      payload: {
        institution_id: "11111111-1111-4111-8111-111111111111",
        institution_name: "Example University",
        email: "billing@example.edu",
        billing_legal_name: "Example University",
        previous_status: "ACTIVE",
        new_status: "GRACE_PERIOD",
        plan_name: "Annual 5000",
        current_period_end_utc: "2026-11-30T22:59:59.000Z",
        grace_period_end_utc: "2026-12-14T22:59:59.000Z",
      },
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    });

    expect(message.to).toBe("billing@example.edu");
    expect(message.subject).toContain("GRACE_PERIOD");
    expect(message.text).toContain("Grace period ends");
    expect(message.eventType).toBe(SUBSCRIPTION_STATUS_CHANGED_EVENT);
  });

  it("renders the F-15 coordinator appointment notification (FR-051)", () => {
    const renderer = new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu/",
    });

    const message = renderer.render({
      id: EVENT_ID,
      institutionId: "11111111-1111-4111-8111-111111111111",
      eventType: COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
      aggregateType: "coordinator_appointment",
      aggregateId: USER_ID,
      payload: {
        institution_id: "11111111-1111-4111-8111-111111111111",
        institution_name: "Example University",
        email: "adewale@example.edu",
        full_name: "Dr. Adewale",
        programme_name: "B.Sc. Computer Science",
        programme_code: "CSC",
        academic_session_label: "2026/2027",
      },
      createdAt: new Date("2026-12-01T00:00:00.000Z"),
    });

    expect(message.to).toBe("adewale@example.edu");
    expect(message.subject).toContain("CSC");
    expect(message.subject).toContain("2026/2027");
    expect(message.text).toContain("B.Sc. Computer Science");
    expect(message.text).toContain("multi-factor authentication");
    expect(message.eventType).toBe(
      COORDINATOR_APPOINTMENT_NOTIFICATION_EVENT,
    );
  });


  it("renders every Slice 4 notification registered in Step 0 (summary + deep link only)", () => {
    const renderer = new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu/",
    });
    const base = {
      institution_id: "11111111-1111-4111-8111-111111111111",
      institution_name: "Example University",
      email: "ada@example.edu",
      full_name: "Ada Lovelace",
      programme_name: "B.Sc. Computer Science",
      programme_code: "CSC",
      academic_session_label: "2026/2027",
    };
    const projectId = "33333333-3333-4333-8333-333333333333";
    const cases: Array<{
      eventType: string;
      payload: Record<string, unknown>;
      subjectContains: string;
      textContains: string;
    }> = [
      {
        eventType: COHORT_REGISTRATION_NOTIFICATION_EVENT,
        payload: { ...base, matriculation_number: "CSC/2026/001" },
        subjectContains: "cohort registration",
        textContains: "CSC/2026/001",
      },
      {
        eventType: PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT,
        payload: { ...base, group_code: "CSC-GRP-01" },
        subjectContains: "CSC-GRP-01",
        textContains: "assigned to project group CSC-GRP-01",
      },
      {
        eventType: PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
        payload: {
          ...base,
          group_code: "CSC-GRP-01",
          is_designated_submitter: true,
        },
        subjectContains: "submitter",
        textContains: "designated submitter",
      },
      {
        eventType: PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
        payload: { ...base, group_code: "CSC-GRP-01", change_kind: "REMOVED" },
        subjectContains: "membership",
        textContains: "removed from project group CSC-GRP-01",
      },
      {
        eventType: TOPIC_PROPOSAL_SUBMITTED_NOTIFICATION_EVENT,
        payload: { ...base, project_id: projectId },
        subjectContains: "Topic proposal submitted",
        textContains: "awaiting supervisor",
      },
      {
        eventType: TOPIC_PROPOSAL_DECISION_NOTIFICATION_EVENT,
        payload: { ...base, project_id: projectId, decision: "REJECT" },
        subjectContains: "Topic proposal decision",
        textContains: "rejected",
      },
      {
        eventType: TOPIC_ALTERNATIVE_RESPONSE_NOTIFICATION_EVENT,
        payload: { ...base, project_id: projectId, response: "ACCEPT" },
        subjectContains: "Alternative topic response",
        textContains: "final sign-off",
      },
      {
        eventType: SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT,
        payload: {
          ...base,
          project_id: projectId,
          recipient_kind: "STUDENT",
          supervisor_full_name: "Dr. Okonkwo",
          deep_link_path: "/student/project",
        },
        subjectContains: "Supervisor assignment",
        textContains: "Dr. Okonkwo",
      },
      {
        eventType: SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT,
        payload: {
          ...base,
          project_id: projectId,
          recipient_kind: "FORMER_SUPERVISOR",
          supervisor_full_name: "Dr. Okonkwo",
        },
        subjectContains: "Supervisor reassignment",
        textContains: "access to that project has ended",
      },
    ];

    for (const testCase of cases) {
      const message = renderer.render({
        id: EVENT_ID,
        institutionId: base.institution_id,
        eventType: testCase.eventType,
        aggregateType: "project",
        aggregateId: projectId,
        payload: testCase.payload,
        createdAt: new Date("2027-01-01T00:00:00.000Z"),
      });
      expect(message.to).toBe("ada@example.edu");
      expect(message.subject).toContain(testCase.subjectContains);
      expect(message.text).toContain(testCase.textContains);
      expect(message.text).toContain("B.Sc. Computer Science (CSC)");
      expect(message.eventType).toBe(testCase.eventType);
      expect(message.idempotencyKey).toBe(EVENT_ID);
    }

    // Producer-chosen deep links are honoured; external URLs are rejected.
    const linked = renderer.render({
      id: EVENT_ID,
      institutionId: base.institution_id,
      eventType: SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT,
      aggregateType: "project",
      aggregateId: projectId,
      payload: {
        ...base,
        project_id: projectId,
        recipient_kind: "SUPERVISOR",
        supervisor_full_name: "Dr. Okonkwo",
        deep_link_path: "/supervisor/projects",
      },
      createdAt: new Date("2027-01-01T00:00:00.000Z"),
    });
    expect(linked.text).toContain(
      "https://clario.example.edu/supervisor/projects",
    );
    expect(() =>
      renderer.render({
        id: EVENT_ID,
        institutionId: base.institution_id,
        eventType: COHORT_REGISTRATION_NOTIFICATION_EVENT,
        aggregateType: "student_registration",
        aggregateId: projectId,
        payload: {
          ...base,
          matriculation_number: "CSC/2026/001",
          deep_link_path: "//evil.example.edu/phish",
        },
        createdAt: new Date("2027-01-01T00:00:00.000Z"),
      }),
    ).toThrow(/deep_link_path/);
  });

  it("refuses unregistered event types instead of guessing a template", () => {
    const renderer = new EmailTemplateRenderer({
      cipher: new PayloadCipher(KEY),
      appBaseUrl: "https://clario.example.edu",
    });

    expect(() =>
      renderer.render(passwordResetEvent({ eventType: "SOMETHING_ELSE" })),
    ).toThrow(UnknownOutboxEventTypeError);
  });
});

describe("OutboxRelay (F-71, AC-F71-01/02)", () => {
  it("dispatches a pending event once; a replayed pass sends nothing again", async () => {
    const store = new FakeOutboxStore();
    store.add(passwordResetEvent());
    const sender = new RecordingSender();
    const relay = makeRelay(store, sender);

    const first = await relay.dispatchPending();
    expect(first).toEqual({
      examined: 1,
      dispatched: 1,
      skipped: 0,
      failed: 0,
    });
    expect(sender.messages).toHaveLength(1);
    expect(store.events.get(EVENT_ID)?.processed).toBe(true);
    expect(store.events.get(EVENT_ID)?.payloadPurged).toBe(true);

    // Relay restart / replay: a fresh relay over the same store.
    const restarted = makeRelay(store, sender);
    const second = await restarted.dispatchPending();
    expect(second.dispatched).toBe(0);
    expect(sender.messages).toHaveLength(1);
  });

  it("leaves a failed event unprocessed with its payload intact, then retries after backoff", async () => {
    const store = new FakeOutboxStore();
    store.add(passwordResetEvent());
    const sender = new RecordingSender();
    sender.failuresRemaining = 1;

    let now = 0;
    const relay = makeRelay(store, sender, () => now);

    const failed = await relay.dispatchPending();
    expect(failed).toMatchObject({ examined: 1, dispatched: 0, failed: 1 });
    const stored = store.events.get(EVENT_ID);
    expect(stored?.processed).toBe(false);
    expect(stored?.payloadPurged).toBe(false);
    expect(sender.messages).toHaveLength(0);

    // Still inside the backoff window: not retried yet.
    const tooSoon = await relay.dispatchPending();
    expect(tooSoon.examined).toBe(0);

    now = 1_001;
    const retried = await relay.dispatchPending();
    expect(retried).toMatchObject({ examined: 1, dispatched: 1, failed: 0 });
    expect(sender.messages).toHaveLength(1);
    expect(store.events.get(EVENT_ID)?.processed).toBe(true);
  });

  it("one poison event does not block the rest of the batch", async () => {
    const store = new FakeOutboxStore();
    store.add(
      passwordResetEvent({
        id: "66666666-6666-4666-8666-666666666666",
        eventType: "UNREGISTERED_EVENT",
      }),
    );
    store.add(passwordResetEvent());
    const sender = new RecordingSender();
    const relay = makeRelay(store, sender);

    const result = await relay.dispatchPending();

    expect(result).toMatchObject({ examined: 2, dispatched: 1, failed: 1 });
    expect(sender.messages).toHaveLength(1);
  });
});

describe("LogEmailSender (F-71 dev transport)", () => {
  it("logs dispatch metadata without the body unless explicitly enabled", async () => {
    const lines: string[] = [];
    const logger = pino(
      { level: "info" },
      { write: (line: string) => lines.push(line) },
    );
    const message: EmailMessage = {
      to: "ada@example.edu",
      subject: "[Clario] Reset your password",
      text: `link with ${RAW_TOKEN}`,
      idempotencyKey: EVENT_ID,
      eventType: AUTH_PASSWORD_RESET_REQUESTED_EVENT,
    };

    await new LogEmailSender({ logger, includeBody: false }).send(message);
    expect(lines.join("")).toContain("ada@example.edu");
    expect(lines.join("")).not.toContain(RAW_TOKEN);

    lines.length = 0;
    await new LogEmailSender({ logger, includeBody: true }).send(message);
    expect(lines.join("")).toContain(RAW_TOKEN);
  });
});
