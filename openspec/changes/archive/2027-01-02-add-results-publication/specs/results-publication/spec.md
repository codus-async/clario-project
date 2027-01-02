# Results Approval, Publication, Breakdown and Completion Specification

## Purpose

Behavioral index for Slice 6 Step 7 (F-59–F-62): coordinator
bulk approval and per-project publication of consolidated
results, the student's own published breakdown, and the
five-condition completion status that closes the lifecycle.
Normative requirements live in `/docs`; this file records only
what shipped and points back by ID.

## Requirements

### Requirement: [FR-204/FR-205/FR-206] Bulk result approval
The system SHALL let a coordinator approve consolidated results
for one or many in-scope projects, all-or-nothing per call,
only when every appointed examiner and the supervisor (for
every student) have submitted and a consolidated result exists
for every roster student. Approval sets
APPROVED_READY_FOR_PUBLICATION + lifecycle RESULTS_APPROVED,
records approver/time and audits IDs/scores/status only.
Re-approval from PENDING_COORDINATOR_REAPPROVAL (BR-NEW-03)
uses the same endpoint; already-approved/published is 409.
Cross-scope/missing ids are indistinguishable 404s and abort
the whole batch.

#### Scenario: Batch with one unready project
- **WHEN** a batch contains a consolidated project and an
  incomplete project
- **THEN** the call is rejected 409 and the ready project is
  unchanged

_Source: `docs/consolidated_functional_requirements.md` FR-204–FR-207 · code: `backend/src/modules/coordinator/results-publication.service.ts`_

### Requirement: [FR-208/FR-209/FR-210/FR-211] Per-project publication
The system SHALL publish approved projects without blocking on
unpublished programme-mates (decision 17), reporting programme
completeness as a warning. Publication is atomic per project:
PUBLISHED + published_by/at, lifecycle RESULTS_PUBLISHED or
COMPLETED, consolidated rows published with completion flags
materialised, examiner/supervisor sheets PUBLISHED_LOCKED
(BR-21), audit written, and one outbox notification per
student carrying summary + deep link only — never scores,
grade, outcome or feedback.

#### Scenario: Publish one of two programme projects
- **WHEN** one approved project is published while another is
  still consolidated
- **THEN** publication succeeds, the response warns one
  project is unpublished, and the other project is untouched

_Source: `docs/consolidated_functional_requirements.md` FR-208–FR-212 · code: `backend/src/modules/coordinator/results-publication.service.ts`_

### Requirement: [FR-213/FR-214/FR-215] Student result breakdown
Once published, the system SHALL show each student only their
own breakdown: consolidated examiner document/defence/total,
individual supervisor score/feedback/criteria with the
supervisor named, late penalty, gross/net/final, grade and
outcome. Examiner sheets are anonymised "Examiner 1/2" with
no examiner id or name (decision 18); group members never see
each other's supervisor score, feedback or final result.
Before publication the breakdown is 403 RESULT_NOT_PUBLISHED
with no score fields.

#### Scenario: Group member breakdown
- **WHEN** a group member opens their published breakdown
- **THEN** shared examiner components and only their own
  supervisor score/feedback are present, examiners labelled
  "Examiner 1/2"

_Source: `docs/consolidated_functional_requirements.md` FR-213–FR-215 · code: `backend/src/modules/workspace/student-result.service.ts`_

### Requirement: [FR-216/FR-217/FR-218] Completion status
The system SHALL expose the five condition flags (topic
approved, interim milestones approved, final submission
approved, assessments completed, result published and passed)
for the student's own project, readable before publication
with outcome/grade withheld until published. When conditions
1–4 hold and the result is published the student is COMPLETED
— including a FAIL outcome, which is recorded with
condition 5 and all_conditions_met false (decision 19).

#### Scenario: Failed but completed
- **WHEN** a student with all prior conditions met has a
  published FAIL result
- **THEN** status is COMPLETED with academic_outcome FAIL and
  result_published_and_passed false

_Source: `docs/consolidated_functional_requirements.md` FR-216–FR-218 · code: `backend/src/modules/workspace/student-result.service.ts`, `backend/src/modules/workspace/completion-conditions.ts`_

### Requirement: [Decision 20] Closed-session results work
Approval and publication SHALL remain writable in CLOSED
sessions (results legitimately postdate close); archived
programmes block writes 409 and student reads stay served.
IA/PA are PEP-denied on coordinator and student prefixes.

#### Scenario: Publish after session close
- **WHEN** the session is CLOSED and the coordinator publishes
  an approved project
- **THEN** publication succeeds and the student breakdown is
  readable

_Source: Slice 6 plan decision 20 · code: `backend/src/modules/coordinator/coordinator-scope.ts` (`assertExaminationScopeWritable`)_
