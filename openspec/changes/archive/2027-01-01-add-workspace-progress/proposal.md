## Why

Slice 5 Steps 0–1 laid down document storage and milestone
configuration/deadlines with per-project states. Step 2
(F-28/F-31/F-36/F-38) adds the read models every actor works from:
the unified project workspace, the supervisor dashboard, and
coordinator progress monitoring. All 20 Slice 5 plan defaults were
approved 2027-01-01; coordinator visibility is metadata-only
(decision 6).

## What Changes

- `GET /api/v1/projects/{project_id}/workspace` — owner, active group
  members, designated submitter, assigned supervisor (ACTIVE history)
  and coordinator-of-scope by relationship (SEC-11/SEC-12, BR-03);
  cross-student/cross-group/former-supervisor denied 403, IA/PA denied
  by PEP classification + role check. Approved topic title/status,
  arrangement + roster + designated submitter, assigned supervisor,
  programme guidelines, milestone roadmap with state/effective
  deadline (institution timezone + label)/overdue + due-soon (72h,
  decision 9) indicators, latest version + review status per
  milestone, and the group submission ledger distinguishing shared
  drafts from formal submissions (FR-127/FR-128). Coordinator payload
  is metadata-only: topic titles, filenames, notes and shared-draft
  titles are null. Defence schedule and published result are
  present-but-null until those slices; no other member's individual
  scores serialise (FR-121).
- `GET /api/v1/supervisor/dashboard/projects` — ACTIVE-history
  assignments only (SEC-12), filterable by programme/session/project
  type/milestone stage/pending action/overdue/search (FR-088/FR-100),
  with pending-review and pending-extension counts per project.
  PERFORMANCE_ASSESSMENT_PENDING is contract-complete with no producer
  until the assessment slice.
- `GET /api/v1/coordinator/progress-monitoring` — appointment-scoped
  programme aggregates (per-milestone state counts/percentages, topic
  and lifecycle counts, overdue/pending totals) plus a filterable
  project table with bottleneck filters (milestone + state/overdue,
  AC-F31-02); metadata only (BR-26).
- Progress is authoritative from `project_milestone_states` (FR-098);
  overdue/due-soon derived on read from the effective deadline.
  Shared drafts never count as formal submission (AC-F38-02).
  Read-only: no audit/outbox writes. Zero schema changes.

## Impact

- Affected specs: workspace-progress (new).
- New supervisor router mounted at `/api/v1/supervisor` under the
  Step 0 PEP-confidential classification.
- No client changes; submissions/review/shared-doc writes remain
  Steps 3–5, extensions Step 6, reminders Step 8.
