## Why

Slice 6 Step 4 (F-52–F-55): appointed examiners score the final
document and defence against the F-51 rubric, save drafts, submit
formally, and edit submitted assessments until publication
(BR-21), with the post-approval re-approval safeguard
(BR-NEW-03). All 20 Slice 6 defaults approved 2027-01-02
(structure locking/draft invalidation decision 3, defence
COMPLETED gate decision 11, blindness decision 12, CLOSED-session
carve-out decision 20).

## What Changes

- `PUT /examiner/projects/{id}/assessment/draft` — partial
  document/defence criterion scores + formal feedback autosave
  (FR-180/FR-183/FR-185); omitted components keep stored scores.
  `POST /examiner/projects/{id}/assessment/submit` — formal
  submit or edit of a submitted assessment (FR-187–FR-191).
  Routes match the REST contract §7.2 exactly.
- Scores validate against the live assessment structure (unknown
  criterion / over-max rejected), exact NUMERIC(10,4) strings,
  integer ten-thousandths internally (FR-184/FR-186). Submit
  requires every criterion + feedback 20–5,000; defence scores
  require defence COMPLETED; document scores require and pin the
  approved final version (FR-107).
- Edit after submit: mandatory edit reason 10–500, revision
  increments; after result approval the project flips to
  PENDING_COORDINATOR_REAPPROVAL (service + BR-21 trigger
  backstop, clean errors); after publication PUBLISHED_LOCKED,
  409 BR_21. Draft endpoint closes once submitted.
- Structure locking (FR-177): first submission materialises
  `is_locked`, including submissions against unconfigured
  defaults (only an identical-to-defaults PUT may then create
  the row); pre-submission criteria changes invalidate
  non-conforming examiner drafts in-transaction (decision 3).
- Blindness (BR-17): own sheet only; supervisor/co-examiner
  scores, penalties, supervisory feedback never loaded. IA/PA
  PEP-denied; unassigned/removed in-tenant 403, cross-tenant
  404. Coordinator notified on submit/edit via outbox summary +
  deep link, no scores/feedback; audit IDs/scores/status only.
- CLOSED sessions writable (decision 20); archived programme
  409. No schema changes.

## Impact

- New: examiner-assessment service/schemas/types, shared
  assessment DTO, error code ASSESSMENT_STATE_CONFLICT, audit
  actions, outbox event + template, tests.
- Modified: assessment-structure service (defaults lock, draft
  invalidation), workspace controller/routes/dependencies, app
  comment, PEP test pins, AGENTS.md note.
