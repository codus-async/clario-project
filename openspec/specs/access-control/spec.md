# Access Control Specification

## Purpose

Behavioral index for role and scope-based access control (F-66) as implemented
by the PostgreSQL RLS tenant boundary and the five-gate policy enforcement point
in `backend/src/modules/access-control`. The normative requirements, acceptance
criteria and business rules live in `/docs`; this file records only what shipped
and points back by ID. Seeded as the OpenSpec pilot from Slice 1.

Remediation items from the Slice 1 review are tracked in
`docs/audits/slice1-security-audit.md`; this index records intended shipped
behavior, not audit sign-off.
## Requirements
### Requirement: [FR-229] Mandatory tenant isolation
The system SHALL verify that every queried, mutated or retrieved record belongs
to the actor's institution, enforced by forced RLS and the request PEP.

#### Scenario: Cross-tenant record denied (AC-F66-01)
- **WHEN** an actor supplies a record ID belonging to another institution
- **THEN** the request is blocked before any data is returned

_Source: `docs/clario_mvp_feature_specification5.md` §F-66 · AC-F66-01 · BR-01, SEC-09 · code: `backend/src/modules/access-control`, `backend/src/infrastructure/database/tenant-transaction.ts`_

### Requirement: [FR-230] Scope and assignment isolation
In addition to tenant isolation, the system SHALL enforce role, programme,
session, project, group and assignment boundaries for every actor.
Confidentiality classification SHALL come from explicit route metadata and
fail closed for unclassified protected routes, the BR-25 confidentiality
decision SHALL consider the full set of assigned roles, and every
`/api/v1/platform` route SHALL require an `active_role` of `PLATFORM_ADMIN`.

#### Scenario: Out-of-scope project or programme denied (AC-F66-02)
- **WHEN** a supervisor, examiner, coordinator or student requests a project or programme outside their active assignment scope
- **THEN** the request is blocked with 403 Forbidden

#### Scenario: Confidential academic records stay hidden (BR-25)
- **WHEN** an Institutional or Platform Admin requests confidential project documents, feedback, discussions or grades outside their permitted scope
- **THEN** the request is denied before any data is returned

#### Scenario: Unclassified protected route fails closed (M-9)
- **WHEN** a request reaches a protected route that carries no explicit confidentiality classification
- **THEN** the request is denied for Institutional Admin and Platform Admin contexts instead of defaulting to non-confidential

#### Scenario: Dual-role account cannot bypass BR-25 via active role (M-10, BR-25)
- **WHEN** a user holding both an admin role and an academic role requests confidential records while operating under the academic active role
- **THEN** the request is denied because the confidentiality decision evaluates the full assigned-role set

#### Scenario: Non-platform actor denied platform routes (AC-F01-04)
- **WHEN** an authenticated Institutional Admin or Project Coordinator calls a `/api/v1/platform` route
- **THEN** the request is denied with `403 OUT_OF_ASSIGNMENT_SCOPE` before any handler runs

#### Scenario: Platform admin still faces the MFA gate (SEC-06)
- **WHEN** a Platform Admin without verified MFA calls a `/api/v1/platform` route
- **THEN** the request is denied with `403 MFA_ENROLLMENT_REQUIRED`

_Source: `docs/clario_mvp_feature_specification5.md` §F-66 · FR-230 · AC-F01-04, AC-F66-02 · BR-02, BR-03, BR-25, SEC-06, SEC-10..SEC-16 · code: `backend/src/modules/access-control/pep.policy.ts`, `backend/src/modules/access-control/pep.middleware.ts`_

### Requirement: [FR-231] Deny and log unauthorized attempts
The system SHALL block unauthorized cross-boundary access before returning data
and SHALL record it as a security event.

#### Scenario: Unauthorized attempt is audited
- **WHEN** a tenant, programme or project boundary check fails
- **THEN** the system returns 403 without leaking the record's existence and records a security event for F-82

_Source: `docs/clario_mvp_feature_specification5.md` §F-66 · FR-231 · NFR-AUD, F-82 · code: `backend/src/modules/access-control/pep.middleware.ts`_

