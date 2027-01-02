import { DEADLINE_REMINDER_THRESHOLDS_HOURS } from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * Scheduled deadline jobs (F-79/F-80, FR-272–FR-275), Slice 5 Step 8.
 *
 * `scheduled_deadline_jobs` is the durable schedule: one row per
 * project+milestone+effective-deadline+job-type (DB unique), reminder
 * thresholds 7d/3d/24h before the effective deadline (FR-134 defaults,
 * decision 18 — configurability deferred) plus overdue detection at
 * the deadline. Rows are materialised whenever an effective deadline
 * is set or moves (milestone configuration/propagation, approved
 * extension) and reconciled by the scheduler sweep as a backstop for
 * states created before this step or by paths that do not hook here
 * (allocation/topic approval). The worker sweep executes due rows;
 * this module only maintains the schedule.
 *
 * All helpers run inside the caller's tenant transaction under the
 * per-institution lifecycle lock.
 */

export const DEADLINE_JOB_TYPES = [
  "REMINDER_7D",
  "REMINDER_3D",
  "REMINDER_24H",
  "OVERDUE_DETECTION",
] as const;
export type DeadlineJobType = (typeof DEADLINE_JOB_TYPES)[number];

/** Reminder threshold per job type; overdue detection fires at deadline. */
export const DEADLINE_JOB_THRESHOLD_HOURS: Record<DeadlineJobType, number> = {
  REMINDER_7D: DEADLINE_REMINDER_THRESHOLDS_HOURS[0],
  REMINDER_3D: DEADLINE_REMINDER_THRESHOLDS_HOURS[1],
  REMINDER_24H: DEADLINE_REMINDER_THRESHOLDS_HOURS[2],
  OVERDUE_DETECTION: 0,
};

export function deadlineJobTrigger(
  jobType: DeadlineJobType,
  deadline: Date,
): Date {
  return new Date(
    deadline.getTime() - DEADLINE_JOB_THRESHOLD_HOURS[jobType] * 3_600_000,
  );
}

export interface DeadlineJobScope {
  institutionId: string;
  projectId: string;
  milestoneId: string;
  deadline: Date;
  now: Date;
}

/**
 * Materialises the four job rows for one effective deadline.
 * Idempotent (unique key + skipDuplicates; superseded rows for the
 * same deadline are reactivated, never duplicated). With
 * `includePastTriggers` false (deadline just set/moved by a user
 * action) thresholds already past are not scheduled — a coordinator
 * moving a deadline to tomorrow does not retro-fire the 7d reminder.
 * With it true (scheduler reconciliation/catch-up, FR-275) past
 * triggers are materialised due-immediately so thresholds missed
 * while the worker was down fire exactly once.
 */
export async function materialiseDeadlineJobs(
  tx: Tx,
  input: DeadlineJobScope & { includePastTriggers: boolean },
): Promise<void> {
  const all = DEADLINE_JOB_TYPES.map((jobType) => ({
    jobType,
    trigger: deadlineJobTrigger(jobType, input.deadline),
  }));
  // Catch-up collapse: if several reminder thresholds are already
  // past (worker downtime, or a state entering the window late),
  // only the most urgent missed reminder is materialised — one
  // reminder, not a 7d+3d+24h burst. Future thresholds and overdue
  // detection always materialise.
  const pastReminders = all.filter(
    (job) =>
      job.jobType !== "OVERDUE_DETECTION" &&
      job.trigger.getTime() <= input.now.getTime(),
  );
  const mostUrgentPast = pastReminders.sort(
    (a, b) =>
      DEADLINE_JOB_THRESHOLD_HOURS[a.jobType] -
      DEADLINE_JOB_THRESHOLD_HOURS[b.jobType],
  )[0];
  const jobs = all.filter((job) => {
    if (job.trigger.getTime() > input.now.getTime()) return true;
    if (!input.includePastTriggers) return false;
    return job.jobType === "OVERDUE_DETECTION" || job === mostUrgentPast;
  });
  if (jobs.length === 0) return;
  await tx.scheduled_deadline_jobs.createMany({
    data: jobs.map((job) => ({
      institution_id: input.institutionId,
      project_id: input.projectId,
      milestone_id: input.milestoneId,
      effective_deadline_utc: input.deadline,
      job_type: job.jobType,
      scheduled_trigger_utc: job.trigger,
      status: "SCHEDULED",
    })),
    skipDuplicates: true,
  });
  // A deadline that returns to a previously superseded value
  // reactivates its rows instead of duplicating them.
  await tx.scheduled_deadline_jobs.updateMany({
    where: {
      institution_id: input.institutionId,
      project_id: input.projectId,
      milestone_id: input.milestoneId,
      effective_deadline_utc: input.deadline,
      job_type: { in: jobs.map((job) => job.jobType) },
      status: "SUPERSEDED_BY_EXTENSION",
    },
    data: { status: "SCHEDULED", executed_at: null },
  });
}

/**
 * Deadline moved (programme propagation FR-274 or approved extension
 * FR-143): pending rows for the old deadline are superseded and rows
 * for the new deadline materialised (future triggers only).
 */
export async function rescheduleDeadlineJobs(
  tx: Tx,
  input: DeadlineJobScope,
): Promise<void> {
  await tx.scheduled_deadline_jobs.updateMany({
    where: {
      institution_id: input.institutionId,
      project_id: input.projectId,
      milestone_id: input.milestoneId,
      status: "SCHEDULED",
      effective_deadline_utc: { not: input.deadline },
    },
    data: { status: "SUPERSEDED_BY_EXTENSION" },
  });
  await materialiseDeadlineJobs(tx, { ...input, includePastTriggers: false });
}
