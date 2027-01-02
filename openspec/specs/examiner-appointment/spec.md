# Examiner Appointment Specification

## Purpose

Behavioral index for Slice 6 Step 1 (F-46–F-48): examination
panels, examiner appointment (single and bulk), independence
enforcement and soft-removal. Normative requirements live in
`/docs`; this file records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-153] Coordinator appoints eligible examiners
The system SHALL allow the coordinator of scope to appoint ACTIVE
users holding the PROJECT_EXAMINER role to FINAL_SUBMITTED or
UNDER_EXAMINATION projects in their Programme+Session, moving the
project to UNDER_EXAMINATION on first appointment.

#### Scenario: Appointing eligible examiner (AC-F46-01)
- **WHEN** the coordinator appoints an eligible examiner to a project
- **THEN** the appointment is saved ACTIVE, a PENDING examiner
  assessment is initialised, an audit entry is recorded and the
  examiner is notified by email summary + deep link

_Source: `docs/consolidated_functional_requirements.md` FR-153 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-154] Independence checked before persisting
The system SHALL invoke F-48 independence enforcement before any
examiner appointment is persisted.

_Source: `docs/consolidated_functional_requirements.md` FR-154 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-155] Bulk appointment all-or-nothing
The system SHALL support appointing many examiners to one project
and one examiner to many projects, validating every pair before
any write so a single ineligible pair rejects the whole batch.

_Source: `docs/consolidated_functional_requirements.md` FR-155 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-156] Appointment effects
The system SHALL initialise the examiner assessment record, log an
audit entry and dispatch an appointment notification on appointment.

_Source: `docs/consolidated_functional_requirements.md` FR-156 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-157] Examiner removal before approval/publication
The system SHALL allow soft-removal with a mandatory reason before
the examiner submits and before result approval/publication,
discarding any PENDING/DRAFT assessment and ending access
immediately; removal after submit is blocked.

#### Scenario: Replacing unavailable examiner (AC-F46-02)
- **WHEN** the coordinator removes an unsubmitted examiner
- **THEN** the appointment is REMOVED with reason, the draft is
  discarded, access is revoked and the change is audited

_Source: `docs/consolidated_functional_requirements.md` FR-157 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-158] Panel size configuration
The system SHALL allow named examination panels carrying a required
examiner count (≥1); appointing under a panel sets the project's
required examiner panel size for consolidation gating.

_Source: `docs/consolidated_functional_requirements.md` FR-158 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-159] Reusable named panels
The system SHALL allow reusable named panels per Programme+Session
(unique name, case-insensitive) and validate panel appointees
against F-48.

_Source: `docs/consolidated_functional_requirements.md` FR-159 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-161] Supervisor never examines own project
The system SHALL block appointment of any current or former
supervisor of the project with 409
`BR_16_EXAMINER_SUPERVISOR_CONFLICT`, with the database trigger as
backstop translated to the same error.

#### Scenario: Block supervisor from examining (AC-F48-01)
- **WHEN** the coordinator attempts to appoint the project's
  current or former supervisor as examiner
- **THEN** the appointment is blocked with a conflict-of-interest error

_Source: `docs/consolidated_functional_requirements.md` FR-161 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_

### Requirement: [FR-163] Assignment-scoped examiner access
Examiner access SHALL key on an ACTIVE appointment only, so removal
revokes material access immediately (material surfaces land Step 3).

_Source: `docs/consolidated_functional_requirements.md` FR-163 · code: `backend/src/modules/coordinator/examiner-appointment.service.ts`_
