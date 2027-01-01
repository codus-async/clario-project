# Institution Structure Specification

## Purpose

Behavioral index for institutional academic structure (Clario F-09–F-12):
institution profile/timezone, the Faculty → Department → Programme
hierarchy with per-institution uniqueness and archive guards, and Academic
Sessions with a terminal CLOSED state. Institutional users, roles,
coordinators and supervisors (F-13–F-16) are later Slice 3 steps; the
normative requirements live in `/docs`, this file records only what shipped.

## Requirements

### Requirement: [FR-025] Faculty creation
The system SHALL let an Institutional Admin create a Faculty in their own
institution with name, code and optional description, audited (BR-28).

#### Scenario: Faculty created and audited (AC-F09-01)
- **WHEN** an Institutional Admin creates `Faculty of Engineering` (`ENG`)
- **THEN** the Faculty is saved under their institution and a
  `FACULTY_CREATED` audit entry is written in the same transaction

_Source: `docs/clario_mvp_feature_specification1.md` §F-09 · FR-025 · AC-F09-01 · code: `backend/src/modules/institution`_

### Requirement: [FR-026] Faculty uniqueness per institution
The system SHALL enforce Faculty name and code uniqueness within an
institution (case-insensitive) while allowing other institutions to reuse
them (BR-01).

#### Scenario: Multi-tenant uniqueness (AC-F09-02)
- **WHEN** institution B creates `Faculty of Engineering` (`ENG`) that
  already exists in institution A
- **THEN** it succeeds; a second `ENG` inside A is rejected with a
  duplicate field error

_Source: `docs/clario_mvp_feature_specification1.md` §F-09 · FR-026 · AC-F09-02 · code: `backend/src/modules/institution`_

### Requirement: [FR-027] Faculty update and archive guard
The system SHALL let an Institutional Admin update Faculty name, code,
description or status, and SHALL block archiving a Faculty with active
Departments.

#### Scenario: Archive blocked (AC-F09-03)
- **WHEN** an Institutional Admin archives a Faculty with an ACTIVE
  Department
- **THEN** the request is rejected, instructing them to archive or
  reassign the child departments first

_Source: `docs/clario_mvp_feature_specification1.md` §F-09 · FR-027 · AC-F09-03 · code: `backend/src/modules/institution`_

### Requirement: [FR-028] Department creation under an active Faculty
The system SHALL let an Institutional Admin create a Department only under
an ACTIVE Faculty of their own institution, audited (BR-28).

#### Scenario: Department created (AC-F10-01)
- **WHEN** an Institutional Admin creates `Computer Engineering` (`CPE`)
  under ACTIVE Faculty `ENG`
- **THEN** the Department is linked to `ENG` and audited

#### Scenario: Archived parent rejected (AC-F10-02)
- **WHEN** the parent Faculty is ARCHIVED (or belongs to another tenant)
- **THEN** creation is rejected with a `faculty_id` validation error

_Source: `docs/clario_mvp_feature_specification1.md` §F-10 · FR-028 · AC-F10-01, AC-F10-02 · code: `backend/src/modules/institution`_

### Requirement: [FR-029] Department uniqueness per institution
The system SHALL enforce Department name and code uniqueness within an
institution (case-insensitive, BR-01).

#### Scenario: Duplicate code rejected
- **WHEN** a Department code already exists in the institution under any
  casing
- **THEN** creation/update is rejected with a duplicate field error

_Source: `docs/clario_mvp_feature_specification1.md` §F-10 · FR-029 · code: `backend/src/modules/institution`_

### Requirement: [FR-030] Department update, reassign and archive guard
The system SHALL let an Institutional Admin update Department details,
reassign its parent Faculty within the tenant (cascading the denormalised
programme `faculty_id`), and SHALL block archiving with active Programmes.

#### Scenario: Archive blocked with active Programmes
- **WHEN** an Institutional Admin archives a Department with an ACTIVE
  Programme
- **THEN** the request is rejected until the programmes are archived or
  reassigned

_Source: `docs/clario_mvp_feature_specification1.md` §F-10 · FR-030 · code: `backend/src/modules/institution`_

### Requirement: [FR-031] Programme creation under an active Department
The system SHALL let an Institutional Admin create a Programme only under
an ACTIVE Department, deriving `faculty_id` from that Department and never
accepting it from the client, audited (BR-28).

#### Scenario: Programme created (AC-F11-01)
- **WHEN** an Institutional Admin creates `B.Eng. Computer Engineering`
  (`BENG-CPE`) under ACTIVE Department `CPE`
- **THEN** the Programme is saved under `CPE` with the Department's
  Faculty and audited

_Source: `docs/clario_mvp_feature_specification1.md` §F-11 · FR-031 · AC-F11-01 · code: `backend/src/modules/institution`_

### Requirement: [FR-032] Programme uniqueness per institution
The system SHALL enforce Programme name and code uniqueness within an
institution (case-insensitive, BR-01).

#### Scenario: Duplicate name rejected
- **WHEN** a Programme name already exists in the institution under any
  casing
- **THEN** creation/update is rejected with a duplicate field error

_Source: `docs/clario_mvp_feature_specification1.md` §F-11 · FR-032 · code: `backend/src/modules/institution`_

### Requirement: [FR-033] Programme archive guard
The system SHALL block archiving a Programme with active Coordinator
appointments, project records in an ACTIVE Academic Session, or
cohort registrations in an ACTIVE Academic Session even when
unallocated and appointments are revoked (Slice 4 Step 6);
registrations in UPCOMING sessions SHALL NOT block archiving.

#### Scenario: Archive blocked (AC-F11-02)
- **WHEN** an Institutional Admin archives a Programme with registered
  students/projects in an ACTIVE session (or an ACTIVE coordinator
  appointment)
- **THEN** the request is rejected with an explanatory error

_Source: `docs/clario_mvp_feature_specification1.md` §F-11 · FR-033 · AC-F11-02 · code: `backend/src/modules/institution`_

### Requirement: [FR-034] Academic session creation
The system SHALL let an Institutional Admin create an Academic Session with
a label unique per institution, start/end dates and UPCOMING or ACTIVE
status; multiple ACTIVE sessions and overlapping ranges are allowed.

#### Scenario: Session created active (AC-F12-01)
- **WHEN** an Institutional Admin creates `2026/2027`
  (2026-10-01 → 2027-07-31) as ACTIVE
- **THEN** the session is created, available for Coordinator appointment,
  and audited

_Source: `docs/clario_mvp_feature_specification1.md` §F-12 · FR-034 · AC-F12-01 · code: `backend/src/modules/institution`_

### Requirement: [FR-035] Session date-range validation
The system SHALL reject a session whose end date is not strictly after its
start date (BR-NEW-01).

#### Scenario: Invalid range rejected (AC-F12-02)
- **WHEN** `end_date <= start_date`
- **THEN** the request is rejected with an `end_date` validation error

_Source: `docs/clario_mvp_feature_specification1.md` §F-12 · FR-035 · AC-F12-02 · code: `backend/src/modules/institution`_

### Requirement: [FR-036] Institution profile and timezone
The system SHALL let an Institutional Admin view their institution profile
and update its IANA timezone (validated), audited (BR-28, BR-NEW-01).

#### Scenario: Timezone updated
- **WHEN** an Institutional Admin patches the timezone to a valid IANA zone
- **THEN** it is stored on the institution, returned by the profile, and
  audited; an invalid zone is rejected

_Source: `docs/clario_mvp_feature_specification1.md` §F-12 · FR-036 · code: `backend/src/modules/institution`_

### Requirement: [FR-037] Session closure is terminal
The system SHALL transition sessions only UPCOMING → ACTIVE → CLOSED,
recording `closed_at`/`closed_by` on closure; CLOSED never reopens.
Read-only enforcement over session records (AC-F12-03) lands with the
Slice 4 write routes.

#### Scenario: Illegal transitions rejected
- **WHEN** an Institutional Admin closes an UPCOMING session, reopens a
  CLOSED session, or repeats the current status
- **THEN** the request is rejected with a `status` validation error

_Source: `docs/clario_mvp_feature_specification1.md` §F-12 · FR-037 · AC-F12-03 (deferred enforcement) · code: `backend/src/modules/institution`_
