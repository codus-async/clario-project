## Why

Slice 5 Steps 1–7 set deadlines, submissions, extensions and
penalties, but nothing warned students before a deadline or flagged
missed ones. Step 8 (F-40/F-41/F-79/F-80, final Slice 5 step) adds
the worker sweep over `scheduled_deadline_jobs`. Defaults approved
2027-01-01: 7d/3d/24h thresholds, configurability deferred
(decision 18); email-only, in-app F-72 deferred (decision 19);
CLOSED sessions get no new alerts (decision 20).

## What Changes

- Shared schedule helper (`coordinator/deadline-jobs.ts`):
  materialise/reschedule job rows; milestone configuration and
  deadline propagation now hook it alongside extension approval
  (FR-272/FR-274). User actions schedule future triggers only;
  sweep reconciliation materialises past triggers for catch-up,
  collapsing multiple missed reminder thresholds into the most
  urgent one.
- Worker sweep (`workspace/deadline-scheduler.service.ts`, 60s
  cadence alongside outbox relay + subscription sweep): per
  institution, one tenant transaction under the lifecycle lock;
  reconcile submittable ACTIVE-session states in the 7-day window,
  then execute due rows (batch 200/institution). Dispatch-time
  checks: stale deadline superseded, CLOSED superseded, UPCOMING/
  LOCKED deferred for catch-up, submitted/approved
  SUPPRESSED_SUBMITTED (FR-135), reminder at/after deadline
  triggered silently (overdue alert covers it).
- Reminder email to student(s)/group + ACTIVE-history supervisor
  (FR-134); overdue sets `is_overdue`/`overdue_detected_at` (first
  detection preserved) and alerts students + supervisor +
  coordinators of scope (FR-136/FR-137/FR-258), idempotent per
  deadline (FR-259/FR-275).
- Subscription-restricted institutions (PENDING_PAYMENT/EXPIRED/
  CANCELLED) are not swept; GRACE_PERIOD and no-row sweep normally.
- Audit `DEADLINE_REMINDER_DISPATCHED`/`MILESTONE_OVERDUE_DETECTED`
  as SYSTEM, IDs/status/counts only; outbox payloads summary +
  deep link with institution timezone (FR-248/FR-272). No route
  mounted; IA/PA have no surface.
- No schema changes.

## Impact

- New: `deadline-jobs.ts`, `deadline-scheduler.service.ts`, tests.
- Modified: milestone + extension hooks, workspace dependencies,
  worker, audit codes, AGENTS.md note.
