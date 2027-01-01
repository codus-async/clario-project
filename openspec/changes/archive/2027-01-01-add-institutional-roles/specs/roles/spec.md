## MODIFIED Requirements

### Requirement: [FR-045] Institutional role assignment and revocation
The system SHALL let an Institutional Admin replace the complete institutional
role set of a user in their own institution via
`PUT /institution/users/{user_id}/roles` (full replacement of a non-empty set
of the five institutional roles, never `PLATFORM_ADMIN`), audited with
before/after role sets; revocation archives the assignment row and
re-assignment reactivates it, preserving history.

#### Scenario: Staff multi-role assignment (AC-F14-01)
- **WHEN** an Institutional Admin assigns both `PROJECT_SUPERVISOR` and
  `PROJECT_EXAMINER` to a staff user
- **THEN** both roles are granted and the user can switch between the two
  workspaces for their respective assigned projects

#### Scenario: Revoked role loses access immediately (FR-227)
- **WHEN** a role is removed from a user with a live session
- **THEN** the session is revoked in the same transaction, the runtime
  session state is dropped, and the revoked role cannot be claimed again

### Requirement: [FR-046] Student role mutually exclusive with staff/admin roles
The system SHALL reject any role set combining `STUDENT` with
`INSTITUTIONAL_ADMIN`, `PROJECT_COORDINATOR`, `PROJECT_SUPERVISOR` or
`PROJECT_EXAMINER`, while allowing staff combinations of the latter four.

#### Scenario: Student plus examiner rejected (AC-F14-02)
- **WHEN** an Institutional Admin submits a role set containing `STUDENT`
  together with `PROJECT_EXAMINER` or `PROJECT_COORDINATOR`
- **THEN** the request is rejected with a role-incompatibility validation
  error and no assignment changes

### Requirement: [FR-048] Mandatory MFA for Institutional Admin and Coordinator roles
The system SHALL mark MFA mandatory immediately when a user is assigned the
Institutional Admin or Project Coordinator role, SHALL require MFA
verification before those role functions are reachable, and SHALL NOT clear
the mandatory flag when the role is later revoked.

#### Scenario: Coordinator grant triggers MFA (AC-F14-03)
- **WHEN** an Institutional Admin assigns `PROJECT_COORDINATOR` to a
  Supervisor who has not enabled MFA
- **THEN** `mfa_required` is set in the same transaction, live sessions are
  revoked, and the user must complete MFA setup before accessing
  Coordinator features
