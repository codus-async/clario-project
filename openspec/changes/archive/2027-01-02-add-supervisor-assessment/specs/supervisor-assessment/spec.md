# Supervisor Assessment Specification

## Purpose

Behavioral index for Slice 6 Step 5 (F-56 + F-39): supervisor
per-student performance assessment, draft autosave, formal
submission and pre-publication editing under blindness.
Normative requirements live in `/docs`; this file records only
what shipped and points back by ID.

## Requirements

### Requirement: [FR-129/FR-194] One sheet per student
The system SHALL present one supervisor assessment sheet per
student — one for an individual project, one per ACTIVE member
for a group project — generated on read without a write, each
with independent scores, feedback and status.

#### Scenario: Group sheets (AC-F39-01)
- **WHEN** the supervisor opens a 3-member group project
- **THEN** three PENDING sheets are returned, submittable with
  distinct totals (e.g. 28/24/19 of 30)

_Source: `docs/consolidated_functional_requirements.md` FR-129/FR-194 · code: `backend/src/modules/workspace/supervisor-assessment.service.ts`_

### Requirement: [FR-193] Criterion scoring against the F-51 rubric
The system SHALL let the ACTIVE-history supervisor save partial
criterion scores as a server draft and submit the full sheet,
validated against the live assessment structure (each score ≤
criterion max), with the total computed server-side in integer
ten-thousandths (NUMERIC(10,4) strings; client totals rejected)
and qualitative feedback 15–3,000 chars at submit.

#### Scenario: Independent grade submission (AC-F56-01)
- **WHEN** the supervisor scores 17.5/20 performance and
  8.5/10 interaction with feedback and submits
- **THEN** the sheet records 26.0000/30.0000 SUBMITTED, audit is
  written, coordinators are notified, and the structure locks

_Source: `docs/consolidated_functional_requirements.md` FR-193/FR-196 · code: `backend/src/modules/workspace/supervisor-assessment.service.ts`_

### Requirement: [FR-195] Independence from examiner assessment
The system SHALL never expose examiner scores/feedback or late
penalties on supervisor assessment surfaces, before or after
either side submits (BR-17).

#### Scenario: Supervisor blindness (AC-F56-02)
- **WHEN** examiners have submitted and the supervisor opens
  the assessment sheets
- **THEN** no examiner score, feedback, criterion or penalty
  value appears in the response

_Source: `docs/consolidated_functional_requirements.md` FR-195 · code: `backend/src/modules/workspace/supervisor-assessment.service.ts`_

### Requirement: [FR-197] Edit, re-approval and publication lock
The system SHALL allow editing a submitted sheet before
publication only with a mandatory edit reason (10–500), SHALL
flip an approved project to PENDING_COORDINATOR_REAPPROVAL on
such an edit (BR-NEW-03), and SHALL reject every write after
publication with 409 BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION.

#### Scenario: Post-approval edit
- **WHEN** the supervisor edits a submitted sheet after result
  approval with an edit reason
- **THEN** the revision increments and the project requires
  coordinator re-approval before publication

_Source: `docs/consolidated_functional_requirements.md` FR-197 · code: `backend/src/modules/workspace/supervisor-assessment.service.ts`_

### Requirement: [FR-198] Optional due date, overdue flag only
The system SHALL carry the structure's optional supervisor
assessment due date (OD-07) on the sheets response and flag
overdue while sheets are outstanding, without blocking draft
or submit after the due date.

#### Scenario: Late submission allowed
- **WHEN** the due date has passed with sheets outstanding
- **THEN** `is_overdue` is true and submission still succeeds

_Source: `docs/consolidated_functional_requirements.md` FR-198 · code: `backend/src/modules/workspace/supervisor-assessment.service.ts`_

### Requirement: [SEC-12] Active supervisor only, reassignment inherits
The system SHALL serve these routes only to the ACTIVE-history
supervisor; reassignment revokes the former supervisor
immediately and the new supervisor inherits drafts and
submitted sheets (decision 14). IA/PA are PEP-denied;
cross-tenant projects and off-roster students are
indistinguishable 404s.

#### Scenario: Mid-assessment reassignment
- **WHEN** supervision is reassigned after a draft and a
  submission
- **THEN** the former supervisor is denied and the new
  supervisor sees, completes and edits the inherited sheets

_Source: `docs/consolidated_functional_requirements.md` FR-194 · code: `backend/src/modules/workspace/supervisor-assessment.service.ts`_
