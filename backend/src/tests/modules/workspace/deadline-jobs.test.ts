import { describe, expect, it } from "vitest";

import {
  deadlineJobTrigger,
  materialiseDeadlineJobs,
} from "../../../modules/coordinator/deadline-jobs.js";

/** F-79 schedule materialisation (Step 8): thresholds + catch-up. */

const NOW = new Date("2027-01-02T12:00:00.000Z");
const HOUR = 3_600_000;

function fakeTx(): {
  tx: never;
  created: { job_type: string; scheduled_trigger_utc: Date }[];
} {
  const created: { job_type: string; scheduled_trigger_utc: Date }[] = [];
  const tx = {
    scheduled_deadline_jobs: {
      createMany: async (input: {
        data: { job_type: string; scheduled_trigger_utc: Date }[];
      }) => {
        created.push(...input.data);
        return { count: input.data.length };
      },
      updateMany: async () => ({ count: 0 }),
    },
  };
  return { tx: tx as never, created };
}

const scope = {
  institutionId: "00000000-0000-4000-8000-000000000001",
  projectId: "00000000-0000-4000-8000-000000000002",
  milestoneId: "00000000-0000-4000-8000-000000000003",
  now: NOW,
};

describe("deadline jobs (F-79)", () => {
  it("triggers are 7d/3d/24h before deadline, overdue at deadline", () => {
    const deadline = new Date(NOW.getTime() + 10 * 24 * HOUR);
    expect(deadlineJobTrigger("REMINDER_7D", deadline).getTime()).toBe(
      deadline.getTime() - 168 * HOUR,
    );
    expect(deadlineJobTrigger("REMINDER_3D", deadline).getTime()).toBe(
      deadline.getTime() - 72 * HOUR,
    );
    expect(deadlineJobTrigger("REMINDER_24H", deadline).getTime()).toBe(
      deadline.getTime() - 24 * HOUR,
    );
    expect(deadlineJobTrigger("OVERDUE_DETECTION", deadline).getTime()).toBe(
      deadline.getTime(),
    );
  });

  it("future-only materialisation skips past thresholds", async () => {
    const { tx, created } = fakeTx();
    await materialiseDeadlineJobs(tx, {
      ...scope,
      deadline: new Date(NOW.getTime() + 12 * HOUR),
      includePastTriggers: false,
    });
    expect(created.map((job) => job.job_type)).toEqual(["OVERDUE_DETECTION"]);
  });

  it("catch-up materialises only the most urgent missed reminder", async () => {
    const { tx, created } = fakeTx();
    await materialiseDeadlineJobs(tx, {
      ...scope,
      deadline: new Date(NOW.getTime() + 12 * HOUR),
      includePastTriggers: true,
    });
    expect(created.map((job) => job.job_type).sort()).toEqual([
      "OVERDUE_DETECTION",
      "REMINDER_24H",
    ]);
  });

  it("catch-up after the deadline still materialises overdue detection", async () => {
    const { tx, created } = fakeTx();
    await materialiseDeadlineJobs(tx, {
      ...scope,
      deadline: new Date(NOW.getTime() - HOUR),
      includePastTriggers: true,
    });
    expect(created.map((job) => job.job_type)).toContain("OVERDUE_DETECTION");
  });
});
