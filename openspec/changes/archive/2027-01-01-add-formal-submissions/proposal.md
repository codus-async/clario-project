## Why

Slice 5 Steps 0–2 laid down document storage, milestone
configuration/deadlines and workspace read models. Step 3
(F-32/F-35/F-43) is where supervision actually happens: the owner or
designated submitter formally submits a document version for an
unlocked milestone, lateness is recorded from server receipt, and
version history is preserved immutably. All 20 Slice 5 plan defaults
were approved 2027-01-01 (BR-08 submitter authority, coordinator
metadata-only decision 6, grace affects penalty only decision 16,
ACTIVE-session-only writes decision 20).

## What Changes

- `POST /api/v1/projects/{project_id}/milestones/{milestone_id}/submissions`
  — individual owner or designated submitter only (BR-08;
  non-designated member 409 `BR_08_DESIGNATED_SUBMITTER_ONLY`).
  Multipart file + optional submission notes; revision summary
  required on resubmission (FR-116). Mandatory `Idempotency-Key`
  (also accepted as `X-Idempotency-Key`); a retry with the same token
  and bytes returns the original version, different bytes conflict
  (DAT-05).
- Gates before any write: milestone belongs to the project's
  Programme+Session (else indistinguishable 404), state unlocked
  (`IN_PROGRESS_NOT_SUBMITTED`/`REVISIONS_REQUESTED`/`REJECTED`;
  awaiting-review and approved blocked per FR-106), topic approved
  for Milestone 1 and preceding milestone approved for k>1
  (BR-10/FR-090 backstop), session ACTIVE (CLOSED read-only,
  UPCOMING config-only), results unpublished (FR-145), file passes
  the Step 0 pipeline including per-milestone permitted extensions.
- Effects in one recording transaction under the per-institution
  lifecycle lock, after bytes are validated/scanned/stored (DAT-03):
  immutable-formal storage object, `submission_versions` row
  (version = latest+1, parent = previous), state →
  `SUBMITTED_AWAITING_REVIEW` with latest-version sync and overdue
  cleared, server-receipt vs effective deadline → `is_late` +
  late minutes/days-ceil deadline-exact (FR-146), audit
  `SUBMISSION_VERSION_CREATED` (IDs/status only), supervisor notified
  via outbox summary + deep link (FR-105). Concurrent submissions
  yield exactly one version. Formal final submission moves lifecycle
  to `FINAL_SUBMITTED` (decision 11); examination-document marking is
  derived from the approved final version (decision 10, Step 4).
- `GET /api/v1/projects/{project_id}/milestones/{milestone_id}/versions`
  — chronological version history (FR-118) with notes, revision
  summaries, lateness, review outcome and download paths for
  owner/members/assigned supervisor; coordinator metadata-only
  (filename/notes/summary/download path null, decision 6);
  former supervisor and IA/PA denied. Cursor pagination by version
  number. No delete/overwrite route exists (AC-F35-03, preservation
  trigger backstops).
- Late-penalty calculation hook present in the submission
  transaction (FR-149 ordering pinned); no rule can be configured
  until Step 7, so no penalty row is created yet — existing penalty
  rows serialise on reads.
- New error code `MILESTONE_ALREADY_APPROVED` (409) for FR-106's
  approved-milestone block. Zero schema changes.

## Impact

- Affected specs: submissions (new).
- Submission routes mount at `/api/v1/projects` under the Step 0
  PEP-confidential `/projects/{id}/milestones` classification.
- No client changes; review/feedback Step 4, shared docs Step 5,
  extensions Step 6, penalties Step 7, reminders Step 8.
