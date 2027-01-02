# Defence Scheduling Specification

## Purpose

Behavioral index for Slice 6 Step 2 (F-49): coordinator defence
scheduling, rescheduling, cancellation and completion with overlap
detection and participant notification. Normative requirements live
in `/docs`; this file records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-165] Coordinator schedules a defence in scope
The system SHALL allow the coordinator of scope to schedule one
defence per FINAL_SUBMITTED or UNDER_EXAMINATION project in their
Programme+Session, with defence date within the session, same-day
start/end in the institution timezone (stored UTC), venue 3–250,
optional panel in scope and optional instructions.

#### Scenario: Scheduling and notifying (AC-F49-01)
- **WHEN** the coordinator schedules a project's defence
- **THEN** the schedule is visible in the student/supervisor
  workspace and students/group, supervisor and ACTIVE examiners are
  notified by email summary + deep link detailing date/time/venue

_Source: `docs/consolidated_functional_requirements.md` FR-165 · code: `backend/src/modules/coordinator/defence-schedule.service.ts`_

### Requirement: [FR-166] Overlap detection
The system SHALL block scheduling that double-books an ACTIVE
examiner of the project or the same panel at overlapping times
(409), and SHALL warn (not block) when the same venue overlaps.

#### Scenario: Examiner overlapping timeslot (AC-F49-03)
- **WHEN** an appointed examiner already has an overlapping defence
- **THEN** scheduling is rejected with a conflict error

_Source: `docs/consolidated_functional_requirements.md` FR-166 · code: `backend/src/modules/coordinator/defence-schedule.service.ts`_

### Requirement: [FR-167] Reschedule before approval/publication
The system SHALL allow rescheduling in place (status RESCHEDULED)
and cancellation by deletion before completion, both blocked after
result approval/publication and after completion, with audit
entries. The coordinator SHALL mark the defence COMPLETED
(idempotent, not before its scheduled start).

#### Scenario: Rescheduling venue/time (AC-F49-02)
- **WHEN** the coordinator updates the schedule
- **THEN** workspace views reflect the new time/venue, an audit
  entry is logged and a reschedule notification is dispatched

_Source: `docs/consolidated_functional_requirements.md` FR-167 · code: `backend/src/modules/coordinator/defence-schedule.service.ts`_

### Requirement: [FR-168] Visibility and notification
The system SHALL display the schedule immediately in the
student/group and supervisor workspace (coordinator variant
metadata-only: venue/instructions redacted) and dispatch outbox
notifications to students/group members, the ACTIVE supervisor and
ACTIVE examiners on schedule, reschedule, cancellation and
completion. Examiner workspace visibility lands in Step 3 (F-50).

_Source: `docs/consolidated_functional_requirements.md` FR-168 · code: `backend/src/modules/coordinator/defence-schedule.service.ts`_
