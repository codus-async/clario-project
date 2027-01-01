# Supervisor Reassignment Specification

## Purpose

Behavioral index for F-27 supervisor reassignment (Slice 4 Step 6).
The normative requirements, acceptance criteria and business rules
live in `/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-084] Coordinator reassigns a project to another AVAILABLE supervisor
The system SHALL allow a Project Coordinator to reassign an active
individual or group project in their appointment scope from its
current supervisor to another AVAILABLE supervisor within the
institution (`POST /coordinator/projects/{project_id}/reassign-supervisor`),
requiring a mandatory reason of 10–500 chars. The new supervisor
SHALL pass the F-24 gates (AVAILABLE, ACTIVE account, active
PROJECT_SUPERVISOR role), SHALL differ from the current supervisor,
and reassignment SHALL be blocked once results are published
(decision 12) and when the project has no ACTIVE supervisor (F-24 is
the assignment route). Cross-scope projects SHALL read as 404.

#### Scenario: Seamless handover and continuity (AC-F27-01)
- **WHEN** the coordinator reassigns Project X from Supervisor A to
  Supervisor B with reason "Supervisor A on sabbatical leave"
- **THEN** Supervisor B gains full access, prior approvals and topic
  status are preserved (BR-10), and Supervisor A can no longer access
  the project (SEC-12)

_Source: `docs/consolidated_functional_requirements.md` FR-084 · BR-03, BR-10 · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_

### Requirement: [FR-085] Atomic handover, history retention, audit and notifications
Upon reassignment the system SHALL atomically flip the former
supervision-history row to `REASSIGNED_HISTORICAL` with
ended-at/by/reason, create a new ACTIVE row, sync
`current_supervisor_user_id`, retain both supervisors in history so
neither can ever examine the project (BR-16), append a
`SUPERVISOR_REASSIGNED` audit record (reason as justification,
IDs/status snapshots only), and notify the new supervisor, the former
supervisor and every student on the project via the outbox with
summary context and a deep link only. A→B→A re-reassignment SHALL be
allowed (decision 12).

#### Scenario: Examiner independence preserved across reassignment (AC-F27-02)
- **WHEN** Supervisor A previously supervised Project X before it was
  reassigned to Supervisor B, and A is later appointed examiner
- **THEN** the appointment is blocked (BR-16, DB trigger backstop over
  retained history)

_Source: `docs/consolidated_functional_requirements.md` FR-085 · BR-16, SEC-12, NFR-AUD · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_

### Requirement: [FR-162] No reassignment to a sitting examiner
The system SHALL block reassigning a project to a supervisor who is
already appointed as an ACTIVE examiner on that project
(`409 BR_16_EXAMINER_SUPERVISOR_CONFLICT`) unless the examiner
appointment is first removed.

#### Scenario: Sitting examiner blocked, removed examiner unblocked
- **WHEN** the coordinator reassigns supervision to the project's
  sitting examiner
- **THEN** the reassignment is denied; after the examiner appointment
  is removed, the same reassignment succeeds

_Source: `docs/consolidated_functional_requirements.md` FR-162 · BR-16 · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_
