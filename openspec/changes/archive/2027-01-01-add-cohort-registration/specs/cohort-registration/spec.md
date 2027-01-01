# Cohort Registration Specification

## Purpose

Behavioral index for F-19 cohort registration (Slice 4 Step 1): the
coordinator's (Programme, Session) roster, single registration of
existing or new students, matriculation correction, and removal of
unallocated registrations. The normative requirements, acceptance
criteria and business rules live in `/docs`; this file records only
what shipped and points back by ID.

## Requirements

### Requirement: [FR-059] Register existing or new students into the appointed cohort
The system SHALL allow a Project Coordinator to register a student into
exactly their appointed (Programme, Academic Session) cohort either by
selecting an existing STUDENT user of the institution (INVITED allowed,
DEACTIVATED rejected, no capacity consumed, matriculation number taken
from the user's institutional ID) or by entering a new student record
(full name, email, matriculation number, under-18 indicator), which
creates the INVITED STUDENT user in the same transaction under the
institution capacity gate with global email uniqueness and an
invitation outbox event; programme/session/tenant SHALL never be
accepted from path or body (BR-03).

#### Scenario: Cohort registration (AC-F19-01)
- **WHEN** a coordinator registers a student into their cohort
- **THEN** the registration is created awaiting topic/allocation, the
  student is notified, and the mutation is audited

#### Scenario: Out-of-scope programme (AC-F19-03)
- **WHEN** a coordinator attempts to register a student into a
  programme/session other than their appointment, or their appointment
  has been revoked
- **THEN** the request is denied before any data is written (strict
  boundary rejection / `403 OUT_OF_ASSIGNMENT_SCOPE`)

_Source: `docs/consolidated_functional_requirements.md` FR-059, FR-039 · BR-03, OD-22 · code: `backend/src/modules/coordinator/cohort-student.service.ts`_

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
