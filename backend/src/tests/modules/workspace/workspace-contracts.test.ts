import {
  DEADLINE_REMINDER_THRESHOLDS_HOURS,
  DocumentCategory,
  MILESTONE_DUE_SOON_THRESHOLD_HOURS,
  documentCategorySchema,
  latePenaltyPolicyDtoSchema,
  malwareScanStatusSchema,
  programmeMilestoneDtoSchema,
  storageObjectDtoSchema,
  submissionVersionDtoSchema,
  uploadIdempotencyTokenSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import { EnvironmentSchema } from "../../../config/env.js";
import { EmailTemplateRenderer } from "../../../infrastructure/outbox/email-templates.js";
import {
  DEADLINE_REMINDER_NOTIFICATION_EVENT,
  DISCUSSION_ENTRY_NOTIFICATION_EVENT,
  EXTENSION_DECISION_NOTIFICATION_EVENT,
  EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT,
  EXTENSION_REQUESTED_NOTIFICATION_EVENT,
  LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT,
  MILESTONE_DEADLINE_NOTIFICATION_EVENT,
  OVERDUE_ALERT_NOTIFICATION_EVENT,
  SUBMISSION_RECEIVED_NOTIFICATION_EVENT,
  SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT,
} from "../../../infrastructure/outbox/outbox-events.js";
import { PayloadCipher } from "../../../infrastructure/security/payload-cipher.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_C = "33333333-3333-4333-8333-333333333333";
const NOW = "2027-01-01T12:00:00.000Z";

/**
 * Slice 5 Step 0 registrations: shared DTO/enum contracts with approved
 * defaults pinned (decisions 9/16/17/18), outbox templates for every
 * Slice 5 notification (summary + deep link only, FR-248), and env
 * fail-closed rules for production storage/scanning (decision 3).
 */
describe("Slice 5 shared contracts", () => {
  it("pins due-soon and reminder thresholds (decisions 9, 18)", () => {
    expect(MILESTONE_DUE_SOON_THRESHOLD_HOURS).toBe(72);
    expect([...DEADLINE_REMINDER_THRESHOLDS_HOURS]).toEqual([168, 72, 24]);
  });

  it("accepts every document category and malware status", () => {
    for (const value of Object.values(DocumentCategory)) {
      expect(documentCategorySchema.parse(value)).toBe(value);
    }
    for (const value of ["PENDING_SCAN", "CLEAN", "REJECTED_INFECTED"]) {
      expect(malwareScanStatusSchema.parse(value)).toBe(value);
    }
    expect(malwareScanStatusSchema.safeParse("SKIPPED").success).toBe(false);
  });

  it("parses storage object, milestone, version and penalty DTOs", () => {
    expect(
      storageObjectDtoSchema.parse({
        id: ID_A,
        institutionId: ID_B,
        projectId: ID_C,
        uploadedByUserId: ID_A,
        documentCategory: "MILESTONE_SUBMISSION",
        sanitizedFileName: "chapter-one.pdf",
        validatedExtension: "pdf",
        validatedMimeType: "application/pdf",
        fileSizeBytes: 1234,
        sha256Checksum: "a".repeat(64),
        malwareScanStatus: "CLEAN",
        isImmutableFormalVersion: true,
        createdAtUtc: NOW,
      }).malwareScanStatus,
    ).toBe("CLEAN");
    expect(
      programmeMilestoneDtoSchema.parse({
        id: ID_A,
        institutionId: ID_B,
        programmeId: ID_C,
        academicSessionId: ID_A,
        sequenceNumber: 1,
        title: "Chapter One",
        milestoneType: "INTERIM",
        description: null,
        requirements: null,
        permittedExtensions: ["pdf", "docx"],
        deadlineUtc: NOW,
      }).sequenceNumber,
    ).toBe(1);
    expect(
      submissionVersionDtoSchema.parse({
        id: ID_A,
        projectId: ID_B,
        milestoneId: ID_C,
        versionNumber: 2,
        parentVersionId: ID_A,
        storageObjectId: ID_B,
        submittedByUserId: ID_C,
        serverReceiptUtc: NOW,
        isLate: true,
        lateDurationMinutes: 90,
        lateDurationDaysCeil: 1,
        revisionSummary: "Addressed supervisor comments",
        reviewDecision: "PENDING",
      }).isLate,
    ).toBe(true);
    // Penalty rates are NUMERIC(10,4) strings, never floats (§3.4).
    expect(
      latePenaltyPolicyDtoSchema.parse({
        programmeId: ID_A,
        academicSessionId: ID_B,
        enabled: false,
        graceBufferMinutes: 0,
        calculationMode: "DISABLED_ADVISORY_ONLY",
        ratePerDay: "0.0000",
        maxCap: "0.0000",
      }).enabled,
    ).toBe(false);
    expect(
      latePenaltyPolicyDtoSchema.safeParse({
        programmeId: ID_A,
        academicSessionId: ID_B,
        enabled: true,
        graceBufferMinutes: 0,
        calculationMode: "FLAT_MARKS_PER_DAY",
        ratePerDay: 2.5,
        maxCap: "10.0000",
      }).success,
    ).toBe(false);
  });

  it("bounds idempotency tokens to the column width", () => {
    expect(uploadIdempotencyTokenSchema.parse("retry-token-1")).toBe(
      "retry-token-1",
    );
    expect(uploadIdempotencyTokenSchema.safeParse("short").success).toBe(false);
    expect(
      uploadIdempotencyTokenSchema.safeParse("x".repeat(121)).success,
    ).toBe(false);
  });
});

describe("Slice 5 outbox templates (FR-248 summary + deep link)", () => {
  const renderer = new EmailTemplateRenderer({
    cipher: new PayloadCipher(
      "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=",
    ),
    appBaseUrl: "https://clario.example.edu",
  });
  const base = {
    institution_id: ID_A,
    institution_name: "University of Lagos",
    email: "adaeze@example.edu",
    full_name: "Adaeze Okonkwo",
    programme_name: "B.Sc. Computer Science",
    programme_code: "CSC",
    academic_session_label: "2026/2027",
    project_id: ID_B,
    milestone_title: "Chapter One",
    deep_link_path: "/workspace",
  };
  const cases: Array<[string, Record<string, unknown>]> = [
    [
      MILESTONE_DEADLINE_NOTIFICATION_EVENT,
      { deadline_utc: NOW, institution_timezone: "Africa/Lagos" },
    ],
    [
      SUBMISSION_RECEIVED_NOTIFICATION_EVENT,
      { version_number: 1, is_late: false },
    ],
    [
      SUBMISSION_REVIEW_DECISION_NOTIFICATION_EVENT,
      { version_number: 1, decision: "REVISIONS_REQUESTED" },
    ],
    [DISCUSSION_ENTRY_NOTIFICATION_EVENT, { entry_type: "DISCUSSION_COMMENT" }],
    [
      EXTENSION_REQUESTED_NOTIFICATION_EVENT,
      { requested_new_deadline_utc: NOW },
    ],
    [
      EXTENSION_RECOMMENDATION_NOTIFICATION_EVENT,
      { recommendation: "RECOMMENDED" },
    ],
    [
      EXTENSION_DECISION_NOTIFICATION_EVENT,
      { decision: "APPROVED", effective_deadline_utc: NOW },
    ],
    [
      DEADLINE_REMINDER_NOTIFICATION_EVENT,
      {
        deadline_utc: NOW,
        institution_timezone: "Africa/Lagos",
        threshold_hours: 24,
      },
    ],
    [
      OVERDUE_ALERT_NOTIFICATION_EVENT,
      { deadline_utc: NOW, institution_timezone: "Africa/Lagos" },
    ],
    [LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT, {}],
  ];

  it("renders every Slice 5 event with a deep link and no content", () => {
    for (const [eventType, extra] of cases) {
      const message = renderer.render({
        id: ID_C,
        institutionId: ID_A,
        eventType,
        aggregateType: "project",
        aggregateId: ID_B,
        payload: { ...base, ...extra },
        createdAt: new Date(NOW),
      });
      expect(message.to, eventType).toBe("adaeze@example.edu");
      expect(message.text, eventType).toContain(
        "https://clario.example.edu/workspace",
      );
      expect(message.subject, eventType).toContain("[Clario]");
    }
  });

  it("rejects non-app-relative deep links", () => {
    expect(() =>
      renderer.render({
        id: ID_C,
        institutionId: ID_A,
        eventType: OVERDUE_ALERT_NOTIFICATION_EVENT,
        aggregateType: "project",
        aggregateId: ID_B,
        payload: {
          ...base,
          deep_link_path: "//evil.example.com",
          deadline_utc: NOW,
          institution_timezone: "Africa/Lagos",
        },
        createdAt: new Date(NOW),
      }),
    ).toThrow();
  });
});

describe("storage/scanner env fail-closed rules (decision 3)", () => {
  const validEnv = {
    NODE_ENV: "development",
    PORT: "3000",
    DATABASE_URL: "postgresql://u:p@localhost:5433/clario",
    DIRECT_URL: "postgresql://u:p@localhost:5433/clario",
    REDIS_URL: "redis://localhost:6380",
    LOG_LEVEL: "info",
    OUTBOX_PAYLOAD_ENCRYPTION_KEY:
      "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=",
  };

  it("defaults to local driver + bypass in development", () => {
    const result = EnvironmentSchema.safeParse(validEnv);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.STORAGE_DRIVER).toBe("local");
      expect(result.data.MALWARE_SCAN_MODE).toBe("bypass");
    }
  });

  it("rejects local storage and scan bypass in production", () => {
    const production = {
      ...validEnv,
      NODE_ENV: "production",
      EMAIL_TRANSPORT: "ses",
      OUTBOX_PAYLOAD_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    };
    expect(EnvironmentSchema.safeParse(production).success).toBe(false);
    expect(
      EnvironmentSchema.safeParse({
        ...production,
        STORAGE_DRIVER: "s3",
        STORAGE_S3_ACCESS_KEY_ID: "key",
        STORAGE_S3_SECRET_ACCESS_KEY: "secret",
        MALWARE_SCAN_MODE: "clamd",
      }).success,
    ).toBe(true);
  });

  it("requires credentials when the s3 driver is selected", () => {
    expect(
      EnvironmentSchema.safeParse({ ...validEnv, STORAGE_DRIVER: "s3" })
        .success,
    ).toBe(false);
  });
});
