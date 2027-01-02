# Reminders and Overdue Detection Specification

## Purpose

Behavioral index for Slice 5 Step 8 (F-40/F-41/F-79/F-80, final
Slice 5 step): deadline reminder scheduling/dispatch and missed-
deadline detection in the worker process. Normative requirements
live in `/docs`; this file records only what shipped and points
back by ID.

## Requirements

### Requirement: [FR-272] Reminder schedules follow effective deadlines
The system SHALL maintain `scheduled_deadline_jobs` rows (7d/3d/24h
reminders + overdue detection, unique per
project+milestone+deadline+job type) materialised when deadlines
are configured, propagated, or extended, and reconciled by the
worker sweep for states entering the reminder window.

_Source: `docs/consolidated_functional_requirements.md` FR-272 · code: `backend/src/modules/coordinator/deadline-jobs.ts`_

### Requirement: [FR-134] Reminders dispatch to student/group and supervisor
The system SHALL dispatch email reminders (summary + deep link,
email-only) to the project student(s) and assigned supervisor at
each threshold reached while the milestone is unsubmitted.

#### Scenario: Upcoming deadline reminder (AC-F40-01)
- **WHEN** the 24-hour threshold is reached and no formal submission exists
- **THEN** student(s) and supervisor receive a reminder email via the outbox

_Source: `docs/consolidated_functional_requirements.md` FR-134 · code: `backend/src/modules/workspace/deadline-scheduler.service.ts`_

### Requirement: [FR-135] Submission suppresses remaining reminders
The system SHALL suppress pending reminders at dispatch time once a
formal submission exists for the milestone (SUPPRESSED_SUBMITTED).

#### Scenario: No reminder after submission (AC-F40-02)
- **WHEN** a project submits before a reminder threshold
- **THEN** no further pre-deadline reminder is sent for that milestone

_Source: `docs/consolidated_functional_requirements.md` FR-135 · code: `backend/src/modules/workspace/deadline-scheduler.service.ts`_

### Requirement: [FR-136] Missed deadlines flag overdue and alert
The system SHALL set `is_overdue`/`overdue_detected_at` when the
effective deadline passes unsubmitted and alert student(s),
supervisor, and coordinators of scope exactly once per deadline.

#### Scenario: Overdue detection and alerting (AC-F41-01)
- **WHEN** the effective deadline passes with no formal submission
- **THEN** the state is flagged overdue and all three parties are notified

_Source: `docs/consolidated_functional_requirements.md` FR-136 · code: `backend/src/modules/workspace/deadline-scheduler.service.ts`_

### Requirement: [FR-275] Catch-up after downtime never duplicates
The system SHALL process missed thresholds exactly once on restart
(job status + unique key), collapsing multiple missed reminder
thresholds into the most urgent one, and SHALL NOT alert for
closed sessions or subscription-restricted institutions.

_Source: `docs/consolidated_functional_requirements.md` FR-275 · code: `backend/src/modules/workspace/deadline-scheduler.service.ts`_
