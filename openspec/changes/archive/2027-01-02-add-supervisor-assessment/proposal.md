# Why

Slice 6 Step 5 (F-56 + F-39): supervisors score each assigned
student's performance/interaction against the F-51 rubric —
one sheet per student, groups included — save drafts, submit
formally, and edit submitted sheets until publication (BR-21),
with the post-approval re-approval safeguard (BR-NEW-03). All 20
Slice 6 defaults approved 2027-01-02 (per-student decision 2,
structure locking/draft invalidation decision 3, reassignment
inheritance decision 14, CLOSED-session carve-out decision 20).

# What Changes

- `GET /supervisor/projects/{id}/assessments` — one sheet per
  student by construction (individual one row, group one per
  ACTIVE member, F-39), generated on read without a write.
  `PUT .../students/{student_user_id}/assessment/draft` —
  partial criterion scores + qualitative feedback autosave.
  `POST .../students/{student_user_id}/assessment/submit` —
  formal submit or edit of a submitted sheet (FR-196/FR-197).
  Routes match the REST contract §7.3 exactly.
- Scores validate against the live assessment structure
  (unknown criterion / over-max rejected), exact NUMERIC(10,4)
  strings, integer ten-thousandths internally, via the shared
  assessment machinery extracted from Step 4 (no parallel copy).
  Submit requires every criterion + feedback 15–3,000. Optional
  due date (OD-07/FR-198) flags overdue, never blocks.
- Only the ACTIVE-history supervisor (SEC-12): reassignment
  revokes the former supervisor immediately; the new supervisor
  inherits drafts and submitted sheets (decision 14). Edit after
  submit: mandatory edit reason 10–500, revision increments;
  after result approval the project flips to
  PENDING_COORDINATOR_REAPPROVAL (service + BR-21 trigger
  backstop, clean errors); after publication writes are 409
  BR_21. Draft endpoint closes once submitted.
- Structure locking (FR-177): first submission materialises
  `is_locked`, including submissions against unconfigured
  defaults; pre-submission criteria changes now also invalidate
  non-conforming supervisor drafts in-transaction (decision 3,
  deferred from Step 4).
- Blindness (FR-195/BR-17): examiner scores/feedback and late
  penalties never loaded; strict shared DTOs pin the response.
  IA/PA PEP-denied; former/unassigned in-tenant 403,
  cross-tenant/off-roster 404. Coordinator notified on
  submit/edit via outbox summary + deep link, no scores/
  feedback; audit IDs/scores/status only.
- CLOSED sessions writable (decision 20); archived programme
  blocks writes 409. No schema changes.

# Impact

- New: supervisor-assessment service/schemas/types, shared
  assessment DTOs, shared assessment machinery
  (`assessment-common.ts`, `assessment.schemas.ts`), audit
  actions, outbox event + template, tests.
- Modified: examiner assessment refactored onto the shared
  machinery (behaviour unchanged), assessment-structure service
  (supervisor rubric subset + supervisor-draft invalidation),
  workspace controller/routes/dependencies, app mount, PEP test
  pins, AGENTS.md note.
