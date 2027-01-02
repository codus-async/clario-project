import { describe, expect, it } from "vitest";

import {
  listDiscussionsQuerySchema,
  postDiscussionBodySchema,
  projectSubmissionParamsSchema,
  reviewSubmissionBodySchema,
} from "../../../modules/workspace/review.schemas.js";

/** F-33/F-34 boundary schemas (Slice 5 Step 4). */

describe("review submission body (FR-109, AC-F33-03)", () => {
  it("accepts approval with or without feedback", () => {
    expect(
      reviewSubmissionBodySchema.parse({ decision: "APPROVED" }),
    ).toEqual({ decision: "APPROVED", feedback: undefined });
    expect(
      reviewSubmissionBodySchema.parse({
        decision: "APPROVED",
        feedback: "Good work.",
      }).feedback,
    ).toBe("Good work.");
  });

  it("requires substantive feedback on revisions and rejection", () => {
    for (const decision of ["REVISIONS_REQUESTED", "REJECTED"] as const) {
      expect(
        reviewSubmissionBodySchema.safeParse({ decision }).success,
      ).toBe(false);
      expect(
        reviewSubmissionBodySchema.safeParse({
          decision,
          feedback: "too short",
        }).success,
      ).toBe(false);
      expect(
        reviewSubmissionBodySchema.safeParse({
          decision,
          feedback: "Please expand the methodology section in detail.",
        }).success,
      ).toBe(true);
    }
  });

  it("rejects PENDING, unknown fields and oversized feedback", () => {
    expect(
      reviewSubmissionBodySchema.safeParse({ decision: "PENDING" }).success,
    ).toBe(false);
    expect(
      reviewSubmissionBodySchema.safeParse({
        decision: "APPROVED",
        programme_id: "00000000-0000-4000-8000-000000000000",
      }).success,
    ).toBe(false);
    expect(
      reviewSubmissionBodySchema.safeParse({
        decision: "APPROVED",
        feedback: "x".repeat(5001),
      }).success,
    ).toBe(false);
  });
});

describe("discussion body/query (FR-112, BR-27)", () => {
  it("defaults entry_type to DISCUSSION_COMMENT and trims", () => {
    expect(
      postDiscussionBodySchema.parse({ comment_body: "  Why?  " }),
    ).toEqual({ comment_body: "Why?", entry_type: "DISCUSSION_COMMENT" });
  });

  it("rejects empty/oversized bodies and unknown fields", () => {
    expect(
      postDiscussionBodySchema.safeParse({ comment_body: "   " }).success,
    ).toBe(false);
    expect(
      postDiscussionBodySchema.safeParse({
        comment_body: "x".repeat(5001),
      }).success,
    ).toBe(false);
    expect(
      postDiscussionBodySchema.safeParse({
        comment_body: "hi",
        project_id: "00000000-0000-4000-8000-000000000000",
      }).success,
    ).toBe(false);
  });

  it("validates params and pagination", () => {
    expect(
      projectSubmissionParamsSchema.safeParse({
        project_id: "not-a-uuid",
        version_id: "00000000-0000-4000-8000-000000000000",
      }).success,
    ).toBe(false);
    expect(listDiscussionsQuerySchema.parse({})).toEqual({ limit: 50 });
    expect(
      listDiscussionsQuerySchema.safeParse({ limit: "101" }).success,
    ).toBe(false);
  });
});
