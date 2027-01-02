## Why

Slice 5 Step 3 made formal submissions possible; Step 4 (F-33/F-34)
closes the supervision loop: the assigned supervisor reviews the
latest version, approval unlocks the next milestone, revisions and
rejection re-open resubmission with mandatory feedback, and students
and supervisor discuss each version in a bound thread. All 20 Slice 5
defaults approved 2027-01-01 (assigned-supervisor-only decisions,
coordinator metadata-only decision 6, examination document derived
decision 10, lifecycle decision 11, append-only discussions
decision 12, ACTIVE-session writes decision 20).

## What Changes

- `POST /api/v1/projects/{project_id}/submissions/{version_id}/review`
  — assigned supervisor only (ACTIVE history; coordinator read-only
  BR-26, former/unassigned supervisor, student and IA/PA denied).
  JSON, or multipart with an optional annotated attachment through
  the Step 0 pipeline (`SUPERVISOR_FEEDBACK_ATTACHMENT`, mandatory
  Idempotency-Key with a file). Only the latest version in
  `SUBMITTED_AWAITING_REVIEW` is reviewable; superseded/decided is
  409 `SUBMISSION_REVIEW_STATE_CONFLICT`.
- Decisions (FR-109): `APPROVED` sets state APPROVED +
  `approved_version_id`/`approved_at`, unlocks the next milestone
  (BR-10), final approval derives the examination document (FR-107)
  and leaves lifecycle `FINAL_SUBMITTED`; `REVISIONS_REQUESTED` /
  `REJECTED` require substantive feedback (≥20 chars, AC-F33-03),
  re-open resubmission (FR-106) and re-evaluate overdue.
- Feedback is a `FORMAL_REVIEW_FEEDBACK` discussion entry bound to
  the version (FR-111); an attachment must accompany written
  feedback. Audit `SUBMISSION_REVIEWED` + student outbox
  notification carry IDs/status/decision only.
- `GET|POST .../submissions/{version_id}/discussions` — version-bound
  thread only (BR-27, no free-floating chat); any active group member
  and the assigned supervisor may read/post (FR-112, BR-08 does not
  apply); coordinator and IA/PA blocked from reading and posting
  (FR-114/BR-25). Supervisor may post standalone formal feedback
  (FR-111); students post `DISCUSSION_COMMENT` only. Chronological,
  author/role/timestamp preserved, append-only (no edit/delete
  route). Counterpart notified via outbox summary + deep link
  (FR-115); comment text never in audit/email.
- Writes require ACTIVE session (CLOSED read-only, UPCOMING
  config-only) and unpublished results; reads stay open in CLOSED.
- Zero schema changes: `submission_versions` review columns and
  `submission_discussions` already exist with RLS.

## Impact

- New: shared review/discussion DTOs, `review.schemas/types/service`,
  schema unit + integration tests, `SUBMISSION_REVIEW_STATE_CONFLICT`
  error code, optional-file upload middleware variant.
- Modified: workspace controller/routes/dependencies, AGENTS.md note.
- No schema/migration, no new dependencies. Coordinator monitoring
  already exposes decision/status (Step 2/3); feedback text remains
  invisible to coordinators (decision 6).
