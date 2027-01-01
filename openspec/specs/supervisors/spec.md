# Supervisors Specification

## Purpose

Behavioral index for supervisor records (F-16, Slice 3 Step 5): an
Institutional Admin records an ACTIVE staff user's title, primary
department, specialization tags and eligibility, with the Supervisor role
auto-granted. The normative requirements, acceptance criteria and business
rules live in `/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-053] Supervisor record contents
The system SHALL let an Institutional Admin (verified MFA, own tenant from
session) create one supervisor record per ACTIVE non-student user via
`POST /institution/supervisors`, capturing academic title/rank, ACTIVE
in-tenant primary department, specialization tags and eligibility
(`AVAILABLE` / `UNAVAILABLE_ON_LEAVE` / `INACTIVE`), and update it via
`PATCH /institution/supervisors/{id}` with unrestricted eligibility
transitions; duplicate records and student/INVITED/DEACTIVATED targets are
rejected. Permitted supervision programmes (FR-053) have no model column
and are deferred: the strict schema rejects the field.

#### Scenario: Record creation grants role and eligibility (AC-F16-01)
- **WHEN** an Institutional Admin creates a supervisor record for Active staff
- **THEN** the Supervisor role is granted if absent and the record is
  list-filterable by eligibility/department for F-24 assignment

### Requirement: [FR-054] Auto-grant Supervisor role
Creating a record SHALL automatically ensure `PROJECT_SUPERVISOR`
(reactivating an archived assignment row), even when initial eligibility
is INACTIVE. Setting INACTIVE does not auto-remove the role (F-14 removal
is unblocked once INACTIVE); returning to a non-INACTIVE status re-grants
the role if it was removed meanwhile. A Supervisor grant is a pure
non-mandatory addition: no session revocation.

### Requirement: [FR-055] Eligibility stored for assignment blocking
Eligibility status SHALL be stored and list-filterable here; blocking
unavailable/inactive supervisors from new assignments and flagging
existing ones (AC-F16-02) is F-24 in Slice 4. Workload limits are OD-04,
out of scope.
