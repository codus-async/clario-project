import { describe, expect, it } from "vitest";

import {
  assessmentMonitoringQuerySchema,
  assessmentReminderBodySchema,
  consolidateProjectBodySchema,
} from "../../../modules/coordinator/schemas/assessment-monitoring.schemas.js";

/**
 * F-57/F-58 boundary schemas (Slice 6 Step 6): strict objects,
 * scope never client-supplied (BR-03), bottleneck filters.
 */

const UUID = "00000000-0000-4000-8000-000000000001";

describe("assessment monitoring schemas (F-57/F-58)", () => {
  it("accepts bottleneck filters and defaults the limit", () => {
    const parsed = assessmentMonitoringQuerySchema.parse({
      readiness_status: "AWAITING_ASSESSMENTS",
      incomplete_examiner: "true",
      incomplete_supervisor: "false",
      overdue: "true",
      project_type: "GROUP",
      pending_examiner_user_id: UUID,
    });
    expect(parsed.incomplete_examiner).toBe(true);
    expect(parsed.incomplete_supervisor).toBe(false);
    expect(parsed.overdue).toBe(true);
    expect(parsed.limit).toBe(25);
  });

  it("rejects smuggled scope and unknown filters", () => {
    for (const body of [
      { programme_id: UUID },
      { academic_session_id: UUID },
      { institution_id: UUID },
      { readiness_status: "READY" },
      { overdue: "yes" },
      { limit: "0" },
      { limit: "101" },
      { search: "" },
    ]) {
      expect(
        assessmentMonitoringQuerySchema.safeParse(body).success,
        JSON.stringify(body),
      ).toBe(false);
    }
  });

  it("consolidate body is strict-empty", () => {
    expect(consolidateProjectBodySchema.parse({})).toEqual({});
    expect(
      consolidateProjectBodySchema.safeParse({ force: true }).success,
    ).toBe(false);
    expect(
      consolidateProjectBodySchema.safeParse({ project_id: UUID }).success,
    ).toBe(false);
  });

  it("reminder body requires a typed recipient", () => {
    expect(
      assessmentReminderBodySchema.parse({
        recipient_type: "EXAMINER",
        recipient_user_id: UUID,
      }),
    ).toEqual({ recipient_type: "EXAMINER", recipient_user_id: UUID });
    for (const body of [
      { recipient_type: "STUDENT", recipient_user_id: UUID },
      { recipient_type: "SUPERVISOR" },
      { recipient_type: "SUPERVISOR", recipient_user_id: "nope" },
      {
        recipient_type: "SUPERVISOR",
        recipient_user_id: UUID,
        message: "hurry",
      },
    ]) {
      expect(assessmentReminderBodySchema.safeParse(body).success).toBe(
        false,
      );
    }
  });
});
