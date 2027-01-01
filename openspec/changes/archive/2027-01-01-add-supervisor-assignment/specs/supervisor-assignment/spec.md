# Supervisor Assignment Specification

## Purpose

Behavioral index for F-24 supervisor assignment + F-25-lite workload
counts (Slice 4 Step 5). The normative requirements, acceptance
criteria and business rules live in `/docs`; this file records only
what shipped and points back by ID.

## Requirements

### Requirement: [FR-081] Supervisor assignment to submitted-topic projects
The system SHALL allow a Project Coordinator to assign an AVAILABLE
supervisor to an individual or group project in their appointment
scope (`POST /coordinator/projects/assign-supervisor`) only when the
project's current topic proposal is `SUBMITTED_AWAITING_SUPERVISOR`;
otherwise it SHALL deny with
`BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR`. Assigning over an existing
ACTIVE supervisor SHALL be rejected (change is F-27 reassignment).

#### Scenario: Individual and group assignment (AC-F24-01)
- **WHEN** the coordinator assigns an AVAILABLE supervisor to an
  individual and a group project that have submitted proposals
- **THEN** the supervisor gains access to both, proposals transition
  to `UNDER_SUPERVISOR_REVIEW`, notifications are dispatched and audit
  records are logged

_Source: `docs/consolidated_functional_requirements.md` FR-081 · BR-03, BR-04, BR-05 · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_

### Requirement: [FR-082] Bulk supervisor assignment, all-or-nothing
The system SHALL support single and bulk assignment in one contract;
a bulk batch SHALL be atomic — if any project or the supervisor fails
a gate, no assignment in the batch is written.

#### Scenario: One ineligible project rolls back the batch
- **WHEN** a bulk batch contains a project with no submitted proposal
- **THEN** the whole batch is rejected and no history, status change,
  audit or notification is written

_Source: `docs/consolidated_functional_requirements.md` FR-082 · BR-03, BR-05 · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_

### Requirement: [FR-083] Assignment effects and notifications
Upon assignment the system SHALL record an ACTIVE supervision-history
row (access by relationship, SEC-12), sync
`current_supervisor_user_id`, transition the proposal to
`UNDER_SUPERVISOR_REVIEW`, append a `SUPERVISOR_ASSIGNED` audit record
with IDs/status only, and notify the supervisor and every student on
the project via the outbox with summary context and a deep link only.

#### Scenario: Unassigned supervisor denied (AC-F24-02)
- **WHEN** a supervisor not assigned to a project attempts to view or
  decide its topic proposal
- **THEN** access is denied with 403

_Source: `docs/consolidated_functional_requirements.md` FR-083 · SEC-12, NFR-AUD · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_

### Requirement: [FR-055] Unavailable supervisors blocked and flagged
The system SHALL exclude UNAVAILABLE_ON_LEAVE/INACTIVE supervisors
from the coordinator selector (`GET /coordinator/supervisors`) and
reject new assignments to them (AC-F16-02), SHALL surface the
assigned supervisor's current eligibility on coordinator
roster/group/monitoring views for F-27, and SHALL show derived
read-only workload counts in the selector (F-25-lite; no F-26 limit,
OD-04; no FR-053 programme gate, deferred).

#### Scenario: Supervisor goes on leave (AC-F16-02)
- **WHEN** a supervisor's eligibility becomes UNAVAILABLE_ON_LEAVE
- **THEN** they disappear from the selector, new assignments to them
  are rejected, and their existing projects are flagged in
  coordinator views

_Source: `docs/consolidated_functional_requirements.md` FR-055 · AC-F16-02 · code: `backend/src/modules/coordinator/supervisor-assignment.service.ts`_
