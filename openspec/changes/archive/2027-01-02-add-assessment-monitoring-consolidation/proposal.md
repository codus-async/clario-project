# Why

Slice 6 Step 6 (F-57 + F-58): coordinators monitor assessment
completeness across their programme/session, drill into submitted
sheets, chase outstanding assessors, and consolidate per-student
results — examiner mean + individual supervisor score − late
penalty, rounded and graded — ready for Step 7 approval. All 20
Slice 6 defaults approved 2027-01-02 (required examiners block
decision 6, arithmetic mean only decision 15, penalty floored at
zero decision 16, CLOSED-session carve-out decision 20).

# What Changes

- `GET /coordinator/assessments/monitoring` — appointment-scope
  completeness per project (examiners appointed/required,
  submitted/pending named; supervisor per student; overdue vs
  structure due date; readiness; KPI aggregates), bottleneck
  filters and cursor pagination following progress monitoring.
  `GET /coordinator/projects/{id}/consolidated-sheet` — submitted
  examiner/supervisor sheets with criterion scores, feedback and
  edit history, late-penalty breakdown, consolidated components,
  per-student results, missing lists. Both match the REST
  contract. Documented additions from the feature spec:
  `POST /coordinator/projects/{id}/consolidate` (F-58 §D
  Trigger/Refresh Consolidation; strict-empty body) and
  `POST /coordinator/projects/{id}/assessments/reminder`
  (FR-201 reminder to an outstanding assessor).
- Consolidation gates on appointed ACTIVE examiners ≥ required
  AND every appointed examiner submitted (decision 6 + BR-20: a
  pending extra appointee blocks, never silently excluded) AND
  supervisor sheet per roster student. The completing submission
  auto-consolidates in-transaction (FR-202) to
  CONSOLIDATED_PENDING_APPROVAL; coordinator refresh recomputes
  until approval (identical refresh is a no-op, exactly-one under
  the lifecycle lock; approved 409, published BR-21 lock).
- Exact arithmetic, no floats: examiner document/defence/total
  arithmetic mean only (decision 15) as an exact rational
  (integer ten-thousandth numerator ÷ examiner count,
  non-terminating means never pre-rounded); gross = exact mean
  total + individual supervisor score (group examiner shared,
  BR-NEW-02); net = max(0, gross − effective late penalty)
  (decision 16), penalty before rounding; final rounding once on
  the exact net (half-up 2dp / half-up integer / NONE_EXACT
  grades on the exact net with 2dp stored rendering, since
  `final_rounded_score` is NUMERIC(10,2)); band min inclusive /
  max exclusive / top inclusive; PASS iff final ≥ pass mark.
  Stored intermediates are NUMERIC(10,4) renderings never fed
  back (no double-rounding). One late penalty counts per
  milestone (approved version's, else latest version's).
- Pre-approval assessment edit invalidates consolidation (rows
  deleted, INCOMPLETE_ASSESSMENTS, coordinator re-consolidates);
  post-approval/reapproval edit and penalty override recalculate
  into PENDING_COORDINATOR_REAPPROVAL (BR-NEW-03); appointing an
  examiner after consolidation invalidates, after
  approval/reapproval is blocked (panel fixed).
- Coordinator-only score visibility: IA/PA PEP-denied,
  cross-scope 404 indistinguishable, pending/draft content never
  serialised. Audit IDs/scores/status only, never feedback;
  outbox summary + deep link, no scores. CLOSED-session
  consolidate/reminder writable (decision 20); archived
  programme writes 409, reads served. No schema changes.
  Approval/publication/breakdown remains Step 7.

# Impact

- New: consolidation calculation + engine, assessment-monitoring
  service/schemas/types, shared monitoring/sheet/result DTOs,
  audit actions, error code, outbox events + templates, tests.
- Modified: coordinator controller/routes/dependencies,
  examiner/supervisor assessment submit hooks, late-penalty
  override hook, examiner appointment guards, assessment
  structure full-structure read, PEP test pins, AGENTS.md note.
