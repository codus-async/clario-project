# Access Control Specification — Delta for close-slice1-audit-blockers

## MODIFIED Requirements

### Requirement: [FR-230] Scope and assignment isolation
In addition to tenant isolation, the system SHALL enforce role, programme,
session, project, group and assignment boundaries for every actor.
Confidentiality classification SHALL come from explicit route metadata and
fail closed for unclassified protected routes, and the BR-25 confidentiality
decision SHALL consider the full set of assigned roles, not only the active
role.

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

_Source: `docs/clario_mvp_feature_specification5.md` §F-66 · AC-F66-02 · BR-02, BR-03, BR-25, SEC-10..SEC-16 · audit §4.1 M-9, M-10 · code: `backend/src/modules/access-control/pep.policy.ts`
