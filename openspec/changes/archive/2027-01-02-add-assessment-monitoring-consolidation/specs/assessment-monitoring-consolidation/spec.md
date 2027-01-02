# Assessment Monitoring and Consolidation Specification

## Purpose

Behavioral index for Slice 6 Step 6 (F-57 + F-58): coordinator
assessment-completeness monitoring, per-project consolidated
sheet, and exact per-student result consolidation up to (not
including) coordinator approval. Normative requirements live in
`/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-199] Coordinator assessment monitoring
The system SHALL present every project in the coordinator's
appointment scope with examiner appointed-vs-required and
submitted-vs-pending (named), supervisor assessment status per
student, overdue state against the structure due date, readiness
status and KPI aggregates, with bottleneck filters (readiness,
incomplete examiner/supervisor, overdue, pending examiner,
supervisor, type, lifecycle, search) and cursor pagination.
Submitted scores are visible to the coordinator only; IA/PA are
PEP-denied and cross-scope projects are indistinguishable 404s.

#### Scenario: Bottleneck view (AC-F57-01)
- **WHEN** the coordinator filters monitoring to incomplete
  examiners and overdue supervisors
- **THEN** only projects with a pending examiner and a missing
  supervisor sheet past the due date are returned, with the
  pending examiner named

_Source: `docs/consolidated_functional_requirements.md` FR-199/FR-201 · code: `backend/src/modules/coordinator/assessment-monitoring.service.ts`_

### Requirement: [FR-200/FR-203] Consolidated sheet drill-down
The system SHALL present, per in-scope project, the submitted
examiner and supervisor sheets (criterion scores, feedback, edit
history), the late-penalty breakdown with the counted total,
consolidated examiner components, per-student consolidated
results and the missing-assessment lists. Pending/draft sheet
content is never serialised.

#### Scenario: Drill-down
- **WHEN** the coordinator opens a consolidated project's sheet
- **THEN** every submitted sheet, the penalty breakdown and each
  student's gross/net/final/grade/outcome are shown

_Source: `docs/consolidated_functional_requirements.md` FR-200/FR-203 · code: `backend/src/modules/coordinator/assessment-monitoring.service.ts`_

### Requirement: [FR-201] Assessment reminders
The system SHALL let the coordinator remind an examiner or
supervisor who actually has an outstanding assessment on the
project, via outbox summary + deep link with no scores or
feedback, audited by IDs/status/count only.

#### Scenario: Reminder to pending examiner
- **WHEN** the coordinator reminds a pending examiner
- **THEN** one reminder notification is queued and a reminder to
  an already-submitted assessor is rejected 409

_Source: `docs/consolidated_functional_requirements.md` FR-201 · code: `backend/src/modules/coordinator/assessment-monitoring.service.ts`_

### Requirement: [FR-202] Consolidation gating and trigger
The system SHALL consolidate only when appointed ACTIVE
examiners meet the required panel size, every appointed examiner
has submitted (a pending extra appointee blocks), and a
supervisor sheet is submitted for every roster student. The
completing submission auto-consolidates in-transaction to
`CONSOLIDATED_PENDING_APPROVAL`; the coordinator Trigger/Refresh
action recomputes until approval (identical refresh is a no-op;
approved numbers lock 409; published is BR-21 locked).

#### Scenario: Incomplete set blocked
- **WHEN** consolidation is triggered with one required examiner
  or one group member's supervisor sheet missing
- **THEN** it is rejected `409 ASSESSMENT_CONSOLIDATION_INCOMPLETE`
  and no result rows are written

_Source: `docs/consolidated_functional_requirements.md` FR-202 · code: `backend/src/modules/workspace/consolidation-engine.ts`_

### Requirement: [FR-202] Exact consolidation arithmetic
The system SHALL combine examiner document/defence/total scores
by arithmetic mean only, carried as an exact rational (integer
ten-thousandth numerator over examiner count, never pre-rounded,
no floats); gross adds the individual supervisor score (group
examiner component shared); net is gross minus the effective
late penalty floored at zero, deducted before rounding; final
rounding applies once to the exact net per structure mode
(half-up 2dp, half-up integer, or exact for grade/pass with a
2dp stored rendering); letter grade bands are min-inclusive,
max-exclusive, top-inclusive; PASS iff final ≥ pass mark.
Stored intermediates are 4dp renderings never fed back into
calculation. One late penalty counts per milestone (approved
version's, else latest version's).

#### Scenario: Group consolidation (AC-F58-01)
- **WHEN** examiners total 55.5 and 60.5 and two group members'
  supervisor scores are 27 and 20
- **THEN** the shared examiner component is 58 and the finals
  are 85 and 78

#### Scenario: Non-terminating mean (AC-F58-02)
- **WHEN** examiner totals are 50, 51, 50 and the supervisor
  score is 25.33
- **THEN** the stored gross is 75.6633 and the final is 75.66,
  computed from the exact mean

_Source: `docs/consolidated_functional_requirements.md` FR-202 · code: `backend/src/modules/workspace/consolidation-calculation.ts`_

### Requirement: [FR-202] Edit invalidation and recalculation
The system SHALL invalidate a pre-approval consolidation on any
assessment edit (rows deleted, project back to
`INCOMPLETE_ASSESSMENTS`, coordinator re-consolidates), and
recalculate into `PENDING_COORDINATOR_REAPPROVAL` when an
assessment edit or late-penalty override lands after approval.
Appointing an examiner after consolidation invalidates it;
after approval/reapproval the panel is fixed and appointment is
blocked.

#### Scenario: Post-approval edit (BR-NEW-03)
- **WHEN** an examiner edits a submitted sheet after result
  approval
- **THEN** results recalculate with the new scores and the
  project is `PENDING_COORDINATOR_REAPPROVAL`

_Source: `docs/consolidated_functional_requirements.md` FR-202 · code: `backend/src/modules/workspace/consolidation-engine.ts`_

### Requirement: [FR-199] Session and programme gates
The system SHALL serve monitoring and sheet reads in CLOSED
sessions and archived programmes, allow consolidate/reminder
writes in CLOSED sessions under the examination/results
carve-out, and block those writes under an archived programme
with 409. Audit carries IDs/scores/status only, never feedback;
outbox carries summary + deep link, never scores.

#### Scenario: CLOSED-session consolidation
- **WHEN** the session is CLOSED and the set is complete
- **THEN** consolidation succeeds; under an archived programme
  it is rejected 409 while reads still serve

_Source: `docs/consolidated_functional_requirements.md` FR-199/FR-202 · code: `backend/src/modules/coordinator/assessment-monitoring.service.ts`_
