# Roles Specification

## Purpose

Behavioral index for institutional role context (F-14) as implemented by the
five-gate policy enforcement point and the session active-role switch. The
normative requirements, acceptance criteria and business rules live in `/docs`;
this file records only what shipped and points back by ID. Grown bottom-up from
the shipped Slice 1 code.

The F-14 role-assignment management routes and UI are not built yet; only
active-role context selection and the request-time consequence of a role
assignment are enforced. Remediation items from the Slice 1 review are tracked
in `docs/audits/slice1-security-audit.md`; this index records intended shipped
behavior, not audit sign-off.

## Requirements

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

_Note: The assignment-triggered enrolment in AC-F14-03 still depends on the F-14 assignment flow, which is not built; the shipped behavior is the request-time guard. The authentication-time counterpart is FR-222 in `auth`._
_Source: `docs/clario_mvp_feature_specification1.md` §F-14 · FR-048 · AC-F14-03 · SEC-06 · audit §4.1 M-3 · code: `backend/src/modules/access-control/pep.policy.ts`, `backend/src/modules/auth/auth.middleware.ts`, `backend/src/app.ts`
