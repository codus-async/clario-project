# Coordinator Module Specification

## Purpose

Behavioral index for the Slice 4 coordinator-module enabler (Step 0):
coordinator scope loading, the closed-session write guard, confidential
route classification, per-project authorization, and the audit/outbox/
contract registration the F-19–F-24 + F-27 steps build on. The normative
requirements, acceptance criteria and business rules live in `/docs`; this
file records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-230] Coordinator scope from the appointment, never the request
The system SHALL derive a coordinator request's (Programme, Academic
Session) scope by re-loading the session-bound appointment inside the
tenant transaction and asserting the active role is `PROJECT_COORDINATOR`;
programme/session from path or body SHALL never be trusted, cached session
labels SHALL never be authoritative, and a revoked or missing appointment
SHALL fail closed with `403 OUT_OF_ASSIGNMENT_SCOPE` (BR-03).

#### Scenario: Cross-programme/session access denied (AC-F15-02)
- **WHEN** a coordinator acts outside their appointed programme/session, or
  their appointment has been revoked
- **THEN** the request is denied 403 before any data is returned

_Source: `docs/consolidated_functional_requirements.md` FR-230 · BR-03, SEC-10 · code: `backend/src/modules/coordinator/coordinator-scope.ts`_

### Requirement: [FR-037] Closed academic session is read-only
Every Slice 4 write SHALL pass one shared guard: UPCOMING and ACTIVE
sessions are writable, a CLOSED session SHALL reject writes with
`409 CLOSED_ACADEMIC_SESSION_READ_ONLY` while reads stay open, and an
archived programme SHALL reject writes with `409 PROGRAMME_ARCHIVED`
(AC-F12-03).

#### Scenario: Write into a closed session blocked (AC-F12-03)
- **WHEN** a coordinator, student or supervisor attempts a Slice 4 write
  in a CLOSED academic session
- **THEN** the write is blocked and the session's records stay immutable

_Source: `docs/consolidated_functional_requirements.md` FR-037 · AC-F12-03, DAT-01 · code: `backend/src/modules/coordinator/coordinator-scope.ts`_

### Requirement: [FR-056] Coordinator and project routes are confidential to admins
The system SHALL classify `/api/v1/coordinator/*`, `/api/v1/supervisor/*`,
`/api/v1/student/*`, `/api/v1/examiner/*` and
`/api/v1/projects/{id}/topic-proposals` (including decision and
alternative-response subpaths) as confidential academic surfaces, denying
Institutional/Platform Admin contexts by full assigned-role set with
`403 CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED` plus a security audit record;
unclassified routes SHALL keep failing closed for admin contexts, and the
non-confidential `/api/v1/projects` metadata rule SHALL never expose topic
titles, topic status or other academic content (FR-057, FR-058, BR-25).

#### Scenario: IA direct request to a coordinator surface denied (AC-F18-01)
- **WHEN** an Institutional Admin directly requests a coordinator cohort
  or topic surface
- **THEN** the request is rejected 403 and logged, with no academic data
  exposed

_Source: `docs/consolidated_functional_requirements.md` FR-056–FR-058 · AC-F18-01/02, BR-25, SEC-14 · code: `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-230] Per-project authorization by relationship
Access to one project SHALL be granted only by relationship — individual
owner student, active group member, designated submitter, assigned
supervisor via the ACTIVE supervision-history row, or coordinator whose
appointment scope matches the project's programme/session — never by role
alone; everyone else SHALL be denied, cross-tenant project ids SHALL read
as 404, and formal-submission authority SHALL raise
`BR_08_DESIGNATED_SUBMITTER_ONLY` for non-designated group members
(SEC-11, SEC-12, BR-08).

#### Scenario: Unassigned supervisor denied (AC-F24-02)
- **WHEN** a supervisor who is not assigned to a project requests it
- **THEN** access is denied 403; after reassignment the former supervisor
  is denied the same way (AC-F27-01)

_Source: `docs/consolidated_functional_requirements.md` FR-230 · SEC-11, SEC-12, BR-08 · code: `backend/src/modules/coordinator/project-access.ts`_

### Requirement: [FR-280] Slice 4 audit and notification registration
Audit action codes and outbox event types with email templates for cohort
registration, allocation, groups, topic proposals/decisions, and
supervisor assignment/reassignment SHALL be registered ahead of their
producers; the module audit helper SHALL always record project,
programme/session scope and the confidential-payload flag with
IDs/status/counts only, and notification emails SHALL carry summary
context plus a deep link, never topic or feedback content (FR-248).

_Source: `docs/consolidated_functional_requirements.md` FR-280, FR-248 · NFR-AUD · code: `backend/src/infrastructure/audit/audit-writer.ts`, `backend/src/infrastructure/outbox/`, `backend/src/modules/coordinator/coordinator-audit.ts`_

### Requirement: [FR-039] Capacity gate shared without behaviour change
The institution user-capacity gate (ACTIVE+INVITED against the contracted
maximum, capped at the 5,000 ceiling, under the per-institution lifecycle
advisory lock) SHALL live in one shared helper used by F-13 single-create,
F-13 bulk import and, from Step 1, F-19 cohort registration, with identical
lock key, counting, limit arithmetic and error messages.

_Source: `docs/consolidated_functional_requirements.md` FR-039 · AC-F13-03 · code: `backend/src/modules/institution/institution-capacity.ts`_
