# Roles Specification — Delta for close-slice1-audit-blockers

## MODIFIED Requirements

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
