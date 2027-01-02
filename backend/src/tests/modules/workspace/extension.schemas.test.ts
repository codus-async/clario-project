import { describe, expect, it } from "vitest";

import {
  coordinatorDecisionBodySchema,
  createExtensionBodySchema,
  listCoordinatorExtensionsQuerySchema,
  listExtensionsQuerySchema,
  supervisorRecommendationBodySchema,
} from "../../../modules/workspace/extension.schemas.js";

/**
 * F-42 boundary schemas (Slice 5 Step 6): strict bodies (scope
 * smuggling rejected, BR-03), offset-bearing deadlines, mandatory
 * reason/comments bounds, adjusted-date rules per action.
 */

const MILESTONE_ID = "0192f2c0-0000-7000-8000-000000000001";
const DEADLINE = "2027-01-15T23:59:00+01:00";
const REASON = "Medical evidence attached for the delay.";

describe("createExtensionBodySchema", () => {
  it("accepts a valid request", () => {
    const parsed = createExtensionBodySchema.parse({
      milestone_id: MILESTONE_ID,
      requested_new_deadline_utc: DEADLINE,
      student_reason: `  ${REASON}  `,
    });
    expect(parsed.student_reason).toBe(REASON);
  });

  it("rejects scope smuggling and short reasons", () => {
    expect(
      createExtensionBodySchema.safeParse({
        milestone_id: MILESTONE_ID,
        requested_new_deadline_utc: DEADLINE,
        student_reason: REASON,
        programme_id: MILESTONE_ID,
      }).success,
    ).toBe(false);
    expect(
      createExtensionBodySchema.safeParse({
        milestone_id: MILESTONE_ID,
        requested_new_deadline_utc: DEADLINE,
        student_reason: "short",
      }).success,
    ).toBe(false);
  });

  it("requires an offset-bearing deadline", () => {
    expect(
      createExtensionBodySchema.safeParse({
        milestone_id: MILESTONE_ID,
        requested_new_deadline_utc: "2027-01-15T23:59:00",
        student_reason: REASON,
      }).success,
    ).toBe(false);
  });
});

describe("supervisorRecommendationBodySchema", () => {
  it("requires comments on both actions (FR-142)", () => {
    expect(
      supervisorRecommendationBodySchema.safeParse({
        recommendation: "RECOMMEND",
      }).success,
    ).toBe(false);
    expect(
      supervisorRecommendationBodySchema.safeParse({
        recommendation: "DECLINE",
        supervisor_comments: "The justification is insufficient here.",
      }).success,
    ).toBe(true);
  });

  it("allows an adjusted date only on RECOMMEND", () => {
    expect(
      supervisorRecommendationBodySchema.safeParse({
        recommendation: "RECOMMEND",
        recommended_deadline_utc: DEADLINE,
        supervisor_comments: "A shorter extension is appropriate.",
      }).success,
    ).toBe(true);
    expect(
      supervisorRecommendationBodySchema.safeParse({
        recommendation: "DECLINE",
        recommended_deadline_utc: DEADLINE,
        supervisor_comments: "The justification is insufficient here.",
      }).success,
    ).toBe(false);
  });
});

describe("coordinatorDecisionBodySchema", () => {
  it("requires comments and forbids a date on REJECT", () => {
    expect(
      coordinatorDecisionBodySchema.safeParse({ decision: "APPROVE" })
        .success,
    ).toBe(false);
    expect(
      coordinatorDecisionBodySchema.safeParse({
        decision: "APPROVE",
        coordinator_comments: "Approved on the supervisor recommendation.",
      }).success,
    ).toBe(true);
    expect(
      coordinatorDecisionBodySchema.safeParse({
        decision: "REJECT",
        approved_extended_deadline_utc: DEADLINE,
        coordinator_comments: "Rejected for the reasons recorded here.",
      }).success,
    ).toBe(false);
  });
});

describe("list query schemas", () => {
  it("defaults project list to ALL and coordinator queue to recommended", () => {
    expect(listExtensionsQuerySchema.parse({}).status).toBe("ALL");
    expect(listCoordinatorExtensionsQuerySchema.parse({}).status).toBe(
      "RECOMMENDED_PENDING_COORDINATOR",
    );
    expect(
      listExtensionsQuerySchema.safeParse({ status: "OPEN" }).success,
    ).toBe(true);
    expect(
      listExtensionsQuerySchema.safeParse({ programme_id: MILESTONE_ID })
        .success,
    ).toBe(false);
  });
});
