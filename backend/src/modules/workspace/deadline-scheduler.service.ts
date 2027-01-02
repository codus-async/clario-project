import { ProjectMilestoneState } from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type appendAuditRecord,
} from "../../infrastructure/audit/audit-writer.js";
import type { withInstitutionScopeTransaction } from "../../infrastructure/database/tenant-transaction.js";
import {
  DEADLINE_REMINDER_NOTIFICATION_EVENT,
  OVERDUE_ALERT_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import {
  DEADLINE_JOB_THRESHOLD_HOURS,
  materialiseDeadlineJobs,
  type DeadlineJobType,
} from "../coordinator/deadline-jobs.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";

type Tx = Prisma.TransactionClient;

/**
 * Reminders + overdue detection (F-40/F-41/F-79/F-80,
 * FR-134–FR-139, FR-258/FR-259, FR-272–FR-275), Slice 5 Step 8.
 *
 * Polling sweep in the existing worker process (plan Step 8: no new
 * queue infrastructure — `scheduled_deadline_jobs` is the durable
 * schedule, unique per project+milestone+deadline+job type, so
 * re-runs and restart catch-up can never re-send, FR-259/FR-275).
 * Each institution is swept in one tenant transaction under the
 * per-institution lifecycle lock, serialising against submissions,
 * extension approvals and deadline propagation, so the
 * dispatch-time checks below are race-safe:
 *
 * 1. Reconcile: materialise job rows (past triggers included) for
 *    submittable states in ACTIVE sessions whose effective deadline
 *    is within the 7-day reminder window or past. This backstops
 *    states created before this step and paths that do not hook
 *    materialisation (allocation, topic approval); user actions that
 *    set/move a deadline materialise future triggers immediately
 *    (milestone service, extension approval, FR-274).
 * 2. Execute due SCHEDULED rows (batch-capped per institution):
 *    - stale deadline (moved since scheduling) → SUPERSEDED;
 *    - CLOSED session → SUPERSEDED (no new alerts, decision 20;
 *      overdue stays computable on read); UPCOMING or LOCKED state
 *      → left SCHEDULED, firing as catch-up once active/unlocked;
 *    - formally submitted/approved → SUPPRESSED_SUBMITTED (FR-135,
 *      checked at dispatch, AC-F40-02);
 *    - reminder at/after the deadline (downtime spanning both) →
 *      TRIGGERED without dispatch; the overdue alert covers it;
 *    - reminder → outbox email to student(s)/group + assigned
 *      supervisor (FR-134; email-only, decision 19);
 *    - overdue → `is_overdue` + `overdue_detected_at` set (first
 *      detection preserved) and outbox alerts to students +
 *      supervisor + coordinators of scope (FR-136/FR-137/FR-258).
 *
 * Subscription-restricted institutions (EXPIRED/CANCELLED/
 * PENDING_PAYMENT) get no new reminders/alerts (plan Step 8);
 * GRACE_PERIOD and no-subscription-row institutions sweep normally.
 * Deadlines are stored UTC and evaluated as instants; the
 * institution timezone travels in the payload for display
 * (FR-272/BR-NEW-01). Audit actor is SYSTEM; payloads carry
 * IDs/status/counts only, emails summary + deep link (FR-248).
 * IA/PA have no surface here — no route is mounted.
 */

const SUBMITTABLE_STATES: readonly string[] = [
  ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED,
  ProjectMilestoneState.REVISIONS_REQUESTED,
  ProjectMilestoneState.REJECTED,
];

const RESTRICTED_SUBSCRIPTION_STATUSES: readonly string[] = [
  "PENDING_PAYMENT",
  "EXPIRED",
  "CANCELLED",
];

/** Due jobs executed per institution per sweep; the rest next poll. */
export const DEADLINE_SWEEP_BATCH_SIZE = 200;

export interface DeadlineSchedulerDependencies {
  listInstitutions: () => Promise<
    { id: string; name: string; timezone_iana: string }[]
  >;
  runInInstitutionScopeTransaction: typeof withInstitutionScopeTransaction;
  auditWriter: { appendAuditRecord: typeof appendAuditRecord };
  now?: () => Date;
}

export interface DeadlineSweepResult {
  institutions: number;
  statesReconciled: number;
  remindersDispatched: number;
  overdueDetected: number;
  suppressedSubmitted: number;
  superseded: number;
  deferred: number;
  failed: number;
}

interface DueJob {
  id: string;
  project_id: string;
  milestone_id: string;
  effective_deadline_utc: Date;
  job_type: string;
  scheduled_trigger_utc: Date;
}

export class DeadlineSchedulerService {
  private readonly deps: DeadlineSchedulerDependencies;
  private readonly now: () => Date;

  constructor(deps: DeadlineSchedulerDependencies) {
    this.deps = deps;
    this.now = deps.now ?? (() => new Date());
  }

  async sweepDueDeadlineJobs(): Promise<DeadlineSweepResult> {
    const now = this.now();
    const institutions = await this.deps.listInstitutions();
    const total: DeadlineSweepResult = {
      institutions: institutions.length,
      statesReconciled: 0,
      remindersDispatched: 0,
      overdueDetected: 0,
      suppressedSubmitted: 0,
      superseded: 0,
      deferred: 0,
      failed: 0,
    };
    for (const institution of institutions) {
      const result = await this.deps.runInInstitutionScopeTransaction(
        institution.id,
        (tx) => this.sweepInstitution(tx, institution, now),
      );
      total.statesReconciled += result.statesReconciled;
      total.remindersDispatched += result.remindersDispatched;
      total.overdueDetected += result.overdueDetected;
      total.suppressedSubmitted += result.suppressedSubmitted;
      total.superseded += result.superseded;
      total.deferred += result.deferred;
      total.failed += result.failed;
    }
    return total;
  }

  private async sweepInstitution(
    tx: Tx,
    institution: { id: string; name: string; timezone_iana: string },
    now: Date,
  ): Promise<Omit<DeadlineSweepResult, "institutions">> {
    const result = {
      statesReconciled: 0,
      remindersDispatched: 0,
      overdueDetected: 0,
      suppressedSubmitted: 0,
      superseded: 0,
      deferred: 0,
      failed: 0,
    };
    await acquireInstitutionLifecycleLock(tx, institution.id);

    const subscription = await tx.institutional_subscriptions.findUnique({
      where: { institution_id: institution.id },
      select: { subscription_status: true },
    });
    if (
      subscription !== null &&
      RESTRICTED_SUBSCRIPTION_STATUSES.includes(
        subscription.subscription_status as string,
      )
    ) {
      return result;
    }

    // 1. Reconcile the schedule for states entering the reminder
    // window (or already past it) in ACTIVE sessions.
    const windowEnd = new Date(now.getTime() + 7 * 86_400_000);
    const states = await tx.project_milestone_states.findMany({
      where: {
        institution_id: institution.id,
        progress_state: { in: [...SUBMITTABLE_STATES] as never[] },
        effective_deadline_utc: { lte: windowEnd },
      },
      select: {
        project_id: true,
        milestone_id: true,
        effective_deadline_utc: true,
      },
      orderBy: { effective_deadline_utc: "asc" },
      take: DEADLINE_SWEEP_BATCH_SIZE,
    });
    for (const state of states) {
      const project = await tx.projects.findFirst({
        where: { id: state.project_id, institution_id: institution.id },
        select: { academic_session_id: true },
      });
      if (project === null) continue;
      const session = await tx.academic_sessions.findFirst({
        where: {
          id: project.academic_session_id,
          institution_id: institution.id,
        },
        select: { status: true },
      });
      if (session?.status !== "ACTIVE") continue;
      await materialiseDeadlineJobs(tx, {
        institutionId: institution.id,
        projectId: state.project_id,
        milestoneId: state.milestone_id,
        deadline: state.effective_deadline_utc,
        now,
        includePastTriggers: true,
      });
      result.statesReconciled += 1;
    }

    // 2. Claim due rows. The lifecycle lock serialises sweeps per
    // institution; SKIP LOCKED additionally protects against a
    // second worker that somehow bypasses it.
    const due = await tx.$queryRaw<DueJob[]>`
      SELECT id, project_id, milestone_id, effective_deadline_utc,
             job_type, scheduled_trigger_utc
      FROM scheduled_deadline_jobs
      WHERE institution_id = ${institution.id}::uuid
        AND status = 'SCHEDULED'
        AND scheduled_trigger_utc <= ${now}
      ORDER BY scheduled_trigger_utc ASC, id ASC
      LIMIT ${DEADLINE_SWEEP_BATCH_SIZE}
      FOR UPDATE SKIP LOCKED`;
    for (const job of due) {
      await this.executeJob(tx, institution, job, now, result);
    }
    return result;
  }

  private async executeJob(
    tx: Tx,
    institution: { id: string; name: string; timezone_iana: string },
    job: DueJob,
    now: Date,
    result: Omit<DeadlineSweepResult, "institutions">,
  ): Promise<void> {
    const finish = async (
      status: string,
      counter: keyof typeof result,
    ): Promise<void> => {
      await tx.scheduled_deadline_jobs.update({
        where: { id: job.id },
        data: { status, executed_at: now },
      });
      result[counter] += 1;
    };

    const [state, project, milestone] = await Promise.all([
      tx.project_milestone_states.findFirst({
        where: {
          institution_id: institution.id,
          project_id: job.project_id,
          milestone_id: job.milestone_id,
        },
        select: {
          id: true,
          progress_state: true,
          effective_deadline_utc: true,
          is_overdue: true,
          overdue_detected_at: true,
        },
      }),
      tx.projects.findFirst({
        where: { id: job.project_id, institution_id: institution.id },
        select: { programme_id: true, academic_session_id: true },
      }),
      tx.programme_milestones.findFirst({
        where: { id: job.milestone_id, institution_id: institution.id },
        select: { title: true },
      }),
    ]);
    if (state === null || project === null || milestone === null) {
      await finish("FAILED", "failed");
      return;
    }
    if (
      state.effective_deadline_utc.getTime() !==
      job.effective_deadline_utc.getTime()
    ) {
      await finish("SUPERSEDED_BY_EXTENSION", "superseded");
      return;
    }
    const session = await tx.academic_sessions.findFirst({
      where: { id: project.academic_session_id, institution_id: institution.id },
      select: { status: true, session_label: true },
    });
    if (session === null) {
      await finish("FAILED", "failed");
      return;
    }
    if (session.status === "CLOSED") {
      await finish("SUPERSEDED_BY_EXTENSION", "superseded");
      return;
    }
    const progressState = state.progress_state as string;
    if (session.status !== "ACTIVE" || progressState === "LOCKED") {
      // Not yet actionable: leave SCHEDULED for catch-up on
      // activation/unlock (FR-275) rather than suppressing.
      result.deferred += 1;
      return;
    }
    if (!SUBMITTABLE_STATES.includes(progressState)) {
      // Formally submitted or approved since scheduling (FR-135).
      await finish("SUPPRESSED_SUBMITTED", "suppressedSubmitted");
      return;
    }

    const deadline = state.effective_deadline_utc;
    const isOverdueJob = job.job_type === "OVERDUE_DETECTION";
    if (!isOverdueJob && now.getTime() >= deadline.getTime()) {
      // Downtime spanned threshold and deadline: the overdue alert
      // covers it; a stale "due soon" reminder would be spam.
      await finish("TRIGGERED", "suppressedSubmitted");
      return;
    }
    if (isOverdueJob && now.getTime() <= deadline.getTime()) {
      result.deferred += 1;
      return;
    }

    const recipientIds = await this.recipientIds(tx, institution.id, {
      projectId: job.project_id,
      programmeId: project.programme_id,
      academicSessionId: project.academic_session_id,
      includeCoordinators: isOverdueJob,
    });
    const dispatched = await this.dispatch(tx, institution, {
      eventType: isOverdueJob
        ? OVERDUE_ALERT_NOTIFICATION_EVENT
        : DEADLINE_REMINDER_NOTIFICATION_EVENT,
      aggregateId: job.id,
      projectId: job.project_id,
      programmeId: project.programme_id,
      sessionLabel: session.session_label,
      milestoneTitle: milestone.title,
      recipientIds,
      extra: isOverdueJob
        ? {
            deadline_utc: deadline.toISOString(),
            institution_timezone: institution.timezone_iana,
          }
        : {
            deadline_utc: deadline.toISOString(),
            institution_timezone: institution.timezone_iana,
            threshold_hours:
              DEADLINE_JOB_THRESHOLD_HOURS[job.job_type as DeadlineJobType],
          },
    });

    if (isOverdueJob) {
      await tx.project_milestone_states.update({
        where: { id: state.id },
        data: {
          is_overdue: true,
          overdue_detected_at: state.overdue_detected_at ?? now,
          updated_at: now,
        },
      });
    }
    await this.deps.auditWriter.appendAuditRecord(tx, {
      institutionId: institution.id,
      programmeId: project.programme_id,
      academicSessionId: project.academic_session_id,
      projectId: job.project_id,
      actorUserId: null,
      actorRole: "SYSTEM",
      actionCode: isOverdueJob
        ? AUDIT_ACTIONS.MILESTONE_OVERDUE_DETECTED
        : AUDIT_ACTIONS.DEADLINE_REMINDER_DISPATCHED,
      targetEntityType: "scheduled_deadline_jobs",
      targetEntityId: job.id,
      previousState: { status: "SCHEDULED", job_type: job.job_type },
      resultingState: {
        status: "TRIGGERED",
        job_type: job.job_type,
        effective_deadline_utc: deadline.toISOString(),
        recipients_notified: dispatched,
        ...(isOverdueJob ? { is_overdue: true } : {}),
      },
      isConfidentialAcademicPayload: true,
      outcome: "SUCCESS",
    });
    await finish(
      "TRIGGERED",
      isOverdueJob ? "overdueDetected" : "remindersDispatched",
    );
  }

  /** Students + ACTIVE-history supervisor (+ coordinators if asked). */
  private async recipientIds(
    tx: Tx,
    institutionId: string,
    input: {
      projectId: string;
      programmeId: string;
      academicSessionId: string;
      includeCoordinators: boolean;
    },
  ): Promise<string[]> {
    const [registrations, supervision, appointments] = await Promise.all([
      tx.student_project_registrations.findMany({
        where: { institution_id: institutionId, project_id: input.projectId },
        select: { student_user_id: true },
      }),
      tx.project_supervision_history.findFirst({
        where: {
          institution_id: institutionId,
          project_id: input.projectId,
          assignment_status: "ACTIVE",
        },
        select: { supervisor_user_id: true },
      }),
      input.includeCoordinators
        ? tx.coordinator_appointments.findMany({
            where: {
              institution_id: institutionId,
              programme_id: input.programmeId,
              academic_session_id: input.academicSessionId,
              status: "ACTIVE",
            },
            select: { user_id: true },
          })
        : Promise.resolve([]),
    ]);
    return [
      ...new Set([
        ...registrations.map((row) => row.student_user_id),
        ...(supervision !== null ? [supervision.supervisor_user_id] : []),
        ...appointments.map((row) => row.user_id),
      ]),
    ];
  }

  private async dispatch(
    tx: Tx,
    institution: { id: string; name: string; timezone_iana: string },
    input: {
      eventType: string;
      aggregateId: string;
      projectId: string;
      programmeId: string;
      sessionLabel: string;
      milestoneTitle: string;
      recipientIds: string[];
      extra: Record<string, unknown>;
    },
  ): Promise<number> {
    if (input.recipientIds.length === 0) return 0;
    const programme = await tx.programmes.findFirst({
      where: { id: input.programmeId, institution_id: institution.id },
      select: { name: true, code: true },
    });
    if (programme === null) return 0;
    const users = await tx.users.findMany({
      where: {
        id: { in: input.recipientIds },
        institution_id: institution.id,
      },
      select: { email: true, full_name: true },
    });
    for (const user of users) {
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: institution.id,
          event_type: input.eventType,
          aggregate_type: "scheduled_deadline_jobs",
          aggregate_id: input.aggregateId,
          payload_jsonb: {
            institution_id: institution.id,
            institution_name: institution.name,
            email: user.email,
            full_name: user.full_name,
            programme_name: programme.name,
            programme_code: programme.code,
            academic_session_label: input.sessionLabel,
            deep_link_path: `/projects/${input.projectId}/workspace`,
            project_id: input.projectId,
            milestone_title: input.milestoneTitle,
            ...input.extra,
          } satisfies Prisma.InputJsonObject,
        },
      });
    }
    return users.length;
  }
}
