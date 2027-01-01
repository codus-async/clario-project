# Roles Specification

## Purpose

Behavioral index for institutional role management and role context (F-14):
the role-replacement route shipped in Slice 3 Step 4, plus the request-time
context separation and MFA gates enforced by the five-gate policy enforcement
point and the session active-role switch since Slice 1. The normative
requirements, acceptance criteria and business rules live in `/docs`; this
file records only what shipped and points back by ID.

Coordinator appointments (F-15) and supervisor records (F-16) shipped in
Slice 3 Step 5 (see `coordinator-appointments` and `supervisors` specs):
appointment/record creation auto-grants the Coordinator/Supervisor role,
revoking an appointment retains the role until F-14 removal, and returning
a supervisor record to non-INACTIVE eligibility re-grants the role if F-14
removed it while INACTIVE. Role grants alone still confer no scoped access. Remediation items from the
Slice 1 review are tracked in `docs/audits/slice1-security-audit.md`; this
index records intended shipped behavior, not audit sign-off.

## Requirements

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

### Requirement: [FR-047] Strict active role context separation
The system SHALL require an account holding multiple roles to operate under an
explicitly selected active role bound to its session, so that Institutional
Admin context never grants access to unassigned academic records.

#### Scenario: Multi-role account must select an active role (AC-F14-01)
- **WHEN** an account holding more than one assigned role sends a request without an active-role header
- **THEN** the request is denied and the caller must switch role through `PUT /api/v1/auth/session/context`

#### Scenario: Active role cannot exceed assigned roles
- **WHEN** the supplied active role is not among the session's assigned roles or differs from the persisted active role
- **THEN** the request is blocked before any record is read

#### Scenario: Confidential academic records stay blocked in admin context (BR-25, SEC-14)
- **WHEN** an Institutional Admin context requests confidential project documents, feedback or grades
- **THEN** the request is denied regardless of any academic roles the same user also holds

_Source: `docs/clario_mvp_feature_specification1.md` §F-14 · FR-047 · AC-F14-01 · BR-25, SEC-14 · code: `backend/src/modules/access-control/pep.policy.ts`, `backend/src/modules/auth/auth.service.ts`_

### Requirement: [FR-048] Mandatory MFA for Institutional Admin and Coordinator roles
The system SHALL treat MFA as mandatory when a user holds the Institutional
Admin or Project Coordinator role and SHALL require verification before those
role functions are reachable, on every protected route regardless of mount
prefix.

#### Scenario: Unverified admin or coordinator session is challenged (AC-F14-03)
- **WHEN** an Institutional Admin or Project Coordinator context has not completed MFA verification
- **THEN** the request is rejected with `MFA_ENROLLMENT_REQUIRED` before the protected operation runs

#### Scenario: Guard applies outside the API prefix (M-3)
- **WHEN** a PRE_MFA session for an Institutional Admin or Project Coordinator requests a protected route that is not mounted under `/api/v1`
- **THEN** the request is challenged with `MFA_ENROLLMENT_REQUIRED` before the handler runs, except for the PRE_MFA allowlist (MFA enroll/verify, logout, heartbeat, activation and password-reset flows)

#### Scenario: Coordinator grant triggers MFA (AC-F14-03)
- **WHEN** an Institutional Admin grants `PROJECT_COORDINATOR` (or `INSTITUTIONAL_ADMIN`) to a user whose `mfa_required` is false
- **THEN** `mfa_required` is set immediately, the user's live sessions are revoked, and the role functions stay unreachable until MFA verification; revoking the role later never clears the flag (sticky)

_Note: The assignment-triggered enrolment in AC-F14-03 is wired through the F-14 replacement route (see FR-045 above); the request-time guard here is its enforcement counterpart, with FR-222 in `auth` at authentication time._
_Source: `docs/clario_mvp_feature_specification1.md` §F-14 · FR-048 · AC-F14-03 · SEC-06 · audit §4.1 M-3 · code: `backend/src/modules/access-control/pep.policy.ts`, `backend/src/modules/auth/auth.middleware.ts`, `backend/src/app.ts`
