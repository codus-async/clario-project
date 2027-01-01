# Cohort Registration Specification

## Purpose

Behavioral index for F-19 cohort registration (Slice 4 Steps 1–2): the
coordinator's (Programme, Session) roster, single and bulk-CSV
registration of existing or new students, matriculation correction, and
removal of unallocated registrations. The normative requirements, acceptance
criteria and business rules live in `/docs`; this file records only
what shipped and points back by ID.

## Requirements

### Requirement: [FR-059] Register existing or new students into the appointed cohort
The system SHALL allow a Project Coordinator to register students into
exactly their appointed (Programme, Academic Session) cohort singly or by
bulk CSV import (`POST /coordinator/students/bulk-import`, documented REST
deviation): a row whose email and matriculation number match the same
existing STUDENT user of the institution registers that user (INVITED
allowed, DEACTIVATED rejected, no capacity consumed, identity fields in
the file not applied), a row matching nobody creates the INVITED STUDENT
user under the institution capacity gate with global email uniqueness and
an invitation outbox event, and email/matriculation identity mismatches
are per-row errors; the import SHALL be atomic with a dry-run preview and
a per-row error report that never echoes cell values (2 MiB / 1,000-row
caps, mirroring F-13), dry-run and rejected imports writing nothing;
programme/session/tenant SHALL never be accepted from path, body or CSV
columns (BR-03).

#### Scenario: Bulk cohort import
- **WHEN** a coordinator uploads a valid cohort CSV (mixed existing and
  new students) after a dry-run preview
- **THEN** all students are registered awaiting topic/allocation in one
  transaction, new students are invited, every registered student is
  notified, and one batch audit record carries counts and IDs only

_Source: `docs/consolidated_functional_requirements.md` FR-059, FR-039, FR-041 · BR-03, OD-22 · code: `backend/src/modules/coordinator/cohort-student.service.ts`, `backend/src/modules/coordinator/cohort-student-import.csv.ts`_

#### Scenario: Out-of-scope programme (AC-F19-03)
- **WHEN** a coordinator attempts to register a student into a
  programme/session other than their appointment, or their appointment
  has been revoked
- **THEN** the request is denied before any data is written (strict
  boundary rejection / `403 OUT_OF_ASSIGNMENT_SCOPE`)

### Requirement: [FR-060] One registration per student per cohort
The system SHALL reject registering the same student, or the same
matriculation number, twice in the same (Programme, Session) cohort as
a validation field error, with the database uniques as backstop under
the per-institution lifecycle lock; the same student in a different
programme or session SHALL be allowed (OD-03).

#### Scenario: Duplicate student in cohort (AC-F19-02)
- **WHEN** the coordinator registers an already-registered student (or
  matriculation number) in the same Programme and Session
- **THEN** the duplicate is rejected and nothing is written

_Source: `docs/consolidated_functional_requirements.md` FR-060 · BR-03, OD-03 · code: `backend/src/modules/coordinator/cohort-student.service.ts`_

### Requirement: [FR-061] Registration initialises participation and notifies
On registration the system SHALL initialise participation status
`REGISTERED_AWAITING_TOPIC` with arrangement `UNASSIGNED`, queue the
cohort registration notification through the transactional outbox
(email-only, summary context only), and append the audit record inside
the business transaction with IDs/status only (BR-28); the F-28
workspace entitlement is recorded, its payload lands in Slice 5.

_Source: `docs/consolidated_functional_requirements.md` FR-061 · BR-28, FR-248 · code: `backend/src/modules/coordinator/cohort-student.service.ts`_

### Requirement: [FR-062] Roster, correction and removal within scope
The system SHALL let the coordinator view, search (name/email/
matriculation) and filter (participation status, allocation type,
topic status) the appointed cohort's roster with cursor pagination,
correct a registration's matriculation number keeping the user's
institutional ID in sync atomically, and remove an unallocated,
never-submitted registration (hard delete of the registration only,
user untouched, re-registration allowed); another scope's registration
SHALL read as 404, writes in a CLOSED session or archived programme
SHALL be denied 409 while reads stay open (AC-F12-03), and IA/PA
contexts SHALL be denied the whole surface (F-18).

_Source: `docs/consolidated_functional_requirements.md` FR-062, FR-037, FR-056 · BR-03, BR-25 · code: `backend/src/modules/coordinator/cohort-student.service.ts`, `backend/src/modules/coordinator/coordinator.routes.ts`_
