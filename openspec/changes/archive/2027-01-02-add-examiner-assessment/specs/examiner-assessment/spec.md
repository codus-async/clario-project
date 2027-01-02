# Examiner Assessment Specification

## Purpose

Behavioral index for Slice 6 Step 4 (F-52–F-55): examiner
document/defence scoring, draft autosave, formal submission and
pre-publication editing under blindness. Normative requirements
live in `/docs`; this file records only what shipped and points
back by ID.

## Requirements

### Requirement: [FR-180] Document criterion scoring with draft autosave
The system SHALL let an ACTIVE-appointment examiner save partial
document criterion scores as a server draft before the defence,
validated against the assessment structure (each ≤ criterion
max), pinning the approved final version evaluated.

#### Scenario: Draft before defence (FR-185)
- **WHEN** the examiner saves document scores while the defence
  is still scheduled
- **THEN** the draft persists with exact subtotal and DRAFT status

_Source: `docs/consolidated_functional_requirements.md` FR-180 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_

### Requirement: [FR-183] Defence criterion scoring after completion
The system SHALL accept defence criterion scores only once the
coordinator has marked the defence COMPLETED, computing the
defence subtotal with full precision.

#### Scenario: Defence scores before completion blocked
- **WHEN** the examiner records defence scores for a scheduled
  defence
- **THEN** the write is rejected 409 ASSESSMENT_STATE_CONFLICT

_Source: `docs/consolidated_functional_requirements.md` FR-183 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_

### Requirement: [FR-184] Exact examiner total and formal feedback
The system SHALL compute Examiner Total = Document + Defence in
integer ten-thousandths (NUMERIC(10,4) strings on the wire) and
capture mandatory formal examination feedback (20–5,000 chars)
before submission.

#### Scenario: Exact precision total (AC-F54-01)
- **WHEN** document scores sum to 33.2500 and defence to 24.5000
- **THEN** the total records 57.7500 with no float drift

_Source: `docs/consolidated_functional_requirements.md` FR-184 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_

### Requirement: [FR-187] Formal submission completeness
The system SHALL formally submit only when every document and
defence criterion is scored and feedback is valid, then notify
coordinators of scope via outbox summary + deep link with no
scores or feedback, and lock the assessment structure.

#### Scenario: Incomplete sheet blocked (AC-F54-02)
- **WHEN** a criterion is unscored at submit
- **THEN** submission is rejected and the draft remains editable

_Source: `docs/consolidated_functional_requirements.md` FR-187 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_

### Requirement: [FR-189] Edit submitted assessment with reason
The system SHALL allow editing a submitted assessment before
publication only with a mandatory edit reason (10–500 chars),
incrementing the revision number and auditing previous/resulting
scores.

#### Scenario: Edit without reason blocked
- **WHEN** a submitted assessment is re-submitted with no reason
- **THEN** the edit is rejected as a validation error

_Source: `docs/consolidated_functional_requirements.md` FR-189 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_

### Requirement: [FR-190] Post-approval edit forces re-approval
The system SHALL revert an approved project's result approval to
PENDING_COORDINATOR_REAPPROVAL when an examiner edits after
approval and before publication, notifying the coordinator.

#### Scenario: Safeguard flip (AC-F55-02)
- **WHEN** an examiner edits a submitted assessment on an
  approved project with a reason
- **THEN** approval reverts and a re-approval notification queues

_Source: `docs/consolidated_functional_requirements.md` FR-190 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_

### Requirement: [FR-191] Publication lock
The system SHALL block every assessment write once results are
published with 409 BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION.

#### Scenario: Edit after publication (AC-F55-03)
- **WHEN** the examiner attempts a draft save or edit on a
  published project
- **THEN** the write is rejected and nothing changes

_Source: `docs/consolidated_functional_requirements.md` FR-191 · code: `backend/src/modules/workspace/examiner-assessment.service.ts`_
