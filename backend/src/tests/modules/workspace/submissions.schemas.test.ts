import { describe, expect, it } from "vitest";

import { calculateLateness } from "../../../modules/workspace/submission.service.js";
import {
  listSubmissionVersionsQuerySchema,
  projectMilestoneParamsSchema,
  submitSubmissionBodySchema,
} from "../../../modules/workspace/submission.schemas.js";

/**
 * F-32/F-35/F-43 boundary schemas + deadline-exact lateness maths.
 * AC-F43-01: deadline 2026-12-01 23:59 WAT (= 22:59 UTC), receipt
 * 2026-12-02 02:14 WAT (= 01:14 UTC) is exactly 2h15m late.
 */
describe("submission schemas (F-32/F-35)", () => {
  it("accepts optional notes/summary and trims blanks away", () => {
    expect(submitSubmissionBodySchema.parse({})).toEqual({});
    expect(
      submitSubmissionBodySchema.parse({
        submission_notes: "  hello  ",
        revision_summary: "   ",
      }),
    ).toEqual({ submission_notes: "hello" });
  });

  it("rejects scope smuggling and short revision summaries", () => {
    expect(
      submitSubmissionBodySchema.safeParse({ programme_id: "x" }).success,
    ).toBe(false);
    expect(
      submitSubmissionBodySchema.safeParse({ revision_summary: "short" })
        .success,
    ).toBe(false);
    expect(
      submitSubmissionBodySchema.safeParse({
        submission_notes: "x".repeat(2001),
      }).success,
    ).toBe(false);
  });

  it("params require UUIDs; history query is bounded", () => {
    expect(
      projectMilestoneParamsSchema.safeParse({
        project_id: "not-a-uuid",
        milestone_id: "also-not",
      }).success,
    ).toBe(false);
    expect(listSubmissionVersionsQuerySchema.parse({})).toEqual({
      limit: 50,
    });
    expect(
      listSubmissionVersionsQuerySchema.safeParse({ limit: "500" }).success,
    ).toBe(false);
    expect(
      listSubmissionVersionsQuerySchema.parse({ limit: "10", cursor: "2" }),
    ).toEqual({ limit: 10, cursor: 2 });
  });
});

describe("calculateLateness (F-43, decision 16)", () => {
  it("on-time and exactly-at-deadline are not late", () => {
    const deadline = new Date("2026-12-01T22:59:00.000Z");
    expect(calculateLateness(deadline, deadline)).toEqual({
      isLate: false,
      lateDurationMinutes: 0,
      lateDurationDaysCeil: 0,
    });
    expect(
      calculateLateness(new Date("2026-12-01T22:58:00.000Z"), deadline)
        .isLate,
    ).toBe(false);
  });

  it("AC-F43-01: 2h15m late records 135 minutes, 1 day ceil", () => {
    expect(
      calculateLateness(
        new Date("2026-12-02T01:14:00.000Z"),
        new Date("2026-12-01T22:59:00.000Z"),
      ),
    ).toEqual({
      isLate: true,
      lateDurationMinutes: 135,
      lateDurationDaysCeil: 1,
    });
  });

  it("sub-minute lateness rounds up to one minute; days ceil", () => {
    const deadline = new Date("2026-12-01T22:59:00.000Z");
    expect(
      calculateLateness(new Date(deadline.getTime() + 30_000), deadline),
    ).toEqual({
      isLate: true,
      lateDurationMinutes: 1,
      lateDurationDaysCeil: 1,
    });
    expect(
      calculateLateness(
        new Date(deadline.getTime() + 25 * 3_600_000),
        deadline,
      ).lateDurationDaysCeil,
    ).toBe(2);
  });
});
