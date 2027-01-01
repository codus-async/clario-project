import { describe, expect, it } from "vitest";

import {
  coordinatorProgressMonitoringQuerySchema,
  listSupervisorDashboardProjectsQuerySchema,
} from "../../../modules/coordinator/schemas/workspace-progress.schemas.js";
import { deriveDeadlineIndicator } from "../../../modules/coordinator/workspace-progress.serializer.js";
import { ProjectMilestoneState } from "@clario/shared-contracts";

const UUID = "018f0000-0000-7000-8000-000000000001";

describe("workspace/progress query schemas (F-28/F-31)", () => {
  it("defaults limit and coerces filters", () => {
    const parsed = listSupervisorDashboardProjectsQuerySchema.parse({
      programme_id: UUID,
      milestone_sequence: "2",
      progress_state: "REVISIONS_REQUESTED",
      pending_action: "OVERDUE_SUBMISSION",
      overdue: "true",
    });
    expect(parsed.limit).toBe(25);
    expect(parsed.milestone_sequence).toBe(2);
    expect(parsed.overdue).toBe(true);
  });

  it("rejects smuggled scope and unknown fields (BR-03)", () => {
    expect(
      listSupervisorDashboardProjectsQuerySchema.safeParse({
        institution_id: UUID,
      }).success,
    ).toBe(false);
    expect(
      coordinatorProgressMonitoringQuerySchema.safeParse({
        programme_id: UUID,
      }).success,
    ).toBe(false);
    expect(
      coordinatorProgressMonitoringQuerySchema.safeParse({
        academic_session_id: UUID,
      }).success,
    ).toBe(false);
  });

  it("accepts bottleneck filter and rejects bad enums/limits", () => {
    const parsed = coordinatorProgressMonitoringQuerySchema.parse({
      milestone_sequence: "2",
      progress_state: "REVISIONS_REQUESTED",
      has_supervisor: "false",
      topic_status: "NO_TOPIC_PROPOSED",
      limit: "10",
    });
    expect(parsed.has_supervisor).toBe(false);
    expect(parsed.limit).toBe(10);
    expect(
      coordinatorProgressMonitoringQuerySchema.safeParse({
        progress_state: "WHATEVER",
      }).success,
    ).toBe(false);
    expect(
      listSupervisorDashboardProjectsQuerySchema.safeParse({ limit: "101" })
        .success,
    ).toBe(false);
    expect(
      listSupervisorDashboardProjectsQuerySchema.safeParse({
        pending_action: "PERFORMANCE_ASSESSMENT_PENDING",
      }).success,
    ).toBe(true);
  });
});

describe("deadline indicator derivation (FR-099, decision 9)", () => {
  const now = new Date("2027-01-01T12:00:00.000Z");
  it("due soon within 72h, overdue after, on track beyond", () => {
    expect(
      deriveDeadlineIndicator({
        state: ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED,
        effectiveDeadlineUtc: new Date("2027-01-03T12:00:00.000Z"),
        now,
        latestVersionIsLate: null,
      }),
    ).toEqual({ indicator: "DUE_SOON", isOverdue: false, isDueSoon: true });
    expect(
      deriveDeadlineIndicator({
        state: ProjectMilestoneState.REVISIONS_REQUESTED,
        effectiveDeadlineUtc: new Date("2026-12-31T12:00:00.000Z"),
        now,
        latestVersionIsLate: false,
      }).indicator,
    ).toBe("OVERDUE");
    expect(
      deriveDeadlineIndicator({
        state: ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED,
        effectiveDeadlineUtc: new Date("2027-02-01T12:00:00.000Z"),
        now,
        latestVersionIsLate: null,
      }).indicator,
    ).toBe("ON_TRACK");
  });

  it("submitted/approved/locked are never overdue", () => {
    const past = new Date("2026-12-01T12:00:00.000Z");
    expect(
      deriveDeadlineIndicator({
        state: ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW,
        effectiveDeadlineUtc: past,
        now,
        latestVersionIsLate: true,
      }),
    ).toEqual({
      indicator: "SUBMITTED_LATE",
      isOverdue: false,
      isDueSoon: false,
    });
    expect(
      deriveDeadlineIndicator({
        state: ProjectMilestoneState.APPROVED,
        effectiveDeadlineUtc: past,
        now,
        latestVersionIsLate: true,
      }).indicator,
    ).toBe("APPROVED");
    expect(
      deriveDeadlineIndicator({
        state: ProjectMilestoneState.LOCKED,
        effectiveDeadlineUtc: past,
        now,
        latestVersionIsLate: null,
      }).indicator,
    ).toBe("LOCKED");
  });
});
