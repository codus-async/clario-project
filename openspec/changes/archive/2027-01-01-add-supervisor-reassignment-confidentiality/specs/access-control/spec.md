# Access Control Specification (delta)

## Requirements

### Requirement: [FR-057] IA visibility limited to administrative metadata
Where an Institutional Admin views user, programme or supervisor
records (F-09–F-16), the system SHALL expose only non-confidential
administrative metadata; Slice 4 gives IA no project/cohort endpoint
(F-17 deferred, decision 14), and the `/api/v1/projects` metadata
classification SHALL cover only the list/single-project shapes —
deeper record routes SHALL NOT inherit it.

#### Scenario: Classification sweep over every mounted route
- **WHEN** every mounted route is classified by the PEP
- **THEN** coordinator/supervisor/student/examiner and per-project
  academic routes are confidential, institution/platform/billing
  admin routes are non-confidential, and unknown deeper project
  record routes are unclassified (admin contexts denied)

_Source: `docs/consolidated_functional_requirements.md` FR-057 · BR-25 · code: `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-058] Direct confidential requests by admins denied and logged
Any attempt by an Institutional or Platform Admin session — including
a dual IA+Supervisor account in any active-role context (BR-25) — to
directly request a confidential academic resource SHALL be rejected
with `403 CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED` and logged by the
security/audit service. A deep `platform` path segment SHALL NOT
reclassify an academic route as a platform surface.

#### Scenario: IA denied reassignment and topic surfaces (AC-F18-01/02 shape)
- **WHEN** an Institutional Admin requests
  `POST /coordinator/projects/{id}/reassign-supervisor` or a topic
  proposal surface
- **THEN** the request is denied 403 before any handler runs and the
  denial is audited

_Source: `docs/consolidated_functional_requirements.md` FR-058 · BR-25, SEC-14, NFR-AUD · code: `backend/src/modules/access-control/pep.policy.ts`, `backend/src/modules/access-control/pep.middleware.ts`_
