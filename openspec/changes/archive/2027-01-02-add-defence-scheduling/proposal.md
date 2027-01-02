## Why

Slice 6 Step 2 (F-49): appointed examiners, students and supervisors
need one authoritative defence date/time/venue. All 20 Slice 6
defaults approved 2027-01-02 (delete-before-completion cancellation
decision 8, examiner/panel overlap block + venue warning decision 9,
final-submission gate decision 10, coordinator completion
decision 11, CLOSED carve-out decision 20).

## What Changes

- `POST|GET /coordinator/defence-schedules`,
  `GET|PATCH|DELETE /coordinator/defence-schedules/{schedule_id}`,
  `POST /coordinator/defence-schedules/{schedule_id}/complete` —
  PEP-confidential coordinator prefix (IA/PA denied), scope from the
  bound appointment only (BR-03). GET list/detail added for IDs
  (Step 1 precedent).
- One schedule per project; PATCH reschedules in place
  (SCHEDULED → RESCHEDULED, identical PATCH no-op), cancellation
  deletes before completion, completion is coordinator-marked and
  idempotent (blocked before the scheduled start).
- Gates: FINAL_SUBMITTED/UNDER_EXAMINATION only, session-bounded
  same-day slot in the institution timezone, venue 3–250, panel in
  scope; changes blocked after COMPLETED and after result
  approval/publication.
- Overlap: examiner/panel double-booking blocks (409), venue
  overlap warns only. Workspace defence field goes live
  (coordinator variant redacts venue/instructions).
- Audit IDs/status/dates only; outbox notification to
  students/group + supervisor + examiners with date/time/venue.
- No schema changes.

## Impact

- New: defence-schedule service/schemas/types/serializer, shared
  examination DTOs, tests.
- Modified: coordinator controller/routes/dependencies,
  workspace-progress serializer/service, error codes, audit
  actions, outbox events/templates, PEP test pins, AGENTS.md note.
