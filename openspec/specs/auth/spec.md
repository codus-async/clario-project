# Auth Specification

## Purpose

Behavioral index for authentication and session management (F-64, F-65) as
implemented in `backend/src/modules/auth`. The normative requirements,
acceptance criteria and business rules live in `/docs`; this file records only
what shipped and points back by ID. Seeded as the OpenSpec pilot from Slice 1.

Remediation items from the Slice 1 review are tracked in
`docs/audits/slice1-security-audit.md`; this index records intended shipped
behavior, not audit sign-off.

FR-228 (client draft preservation) is not indexed yet — the client is still the
create-next-app scaffold.

## Requirements

### Requirement: [FR-219] Authenticate before protected access
The system SHALL require every user to authenticate with a verified identifier
and password before any protected Clario route or operation.

#### Scenario: Unauthenticated request is rejected
- **WHEN** a request reaches a protected route without a valid session
- **THEN** the system rejects it and returns no protected data

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · `docs/consolidated_functional_requirements.md` FR-219 · SEC-01 · code: `backend/src/modules/auth`_

### Requirement: [FR-220] Password policy and breached-password screening
The system SHALL require at least 12 characters and reject passwords found on
the compromised-password list during activation and reset.

#### Scenario: Weak or breached password rejected (AC-F64-01)
- **WHEN** a user submits a 10-character password or a 12-character breached password
- **THEN** the system rejects it, while a unique 14-character non-breached password is accepted

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · AC-F64-01 · SEC-02, SEC-03 · code: `backend/src/modules/auth/auth.password-policy.ts`_

### Requirement: [FR-221] Login rate limiting and temporary lockout
The system SHALL rate-limit login and MFA attempts per IP and identifier and
apply adaptive temporary lockouts without permanent lockout. Dispatch-triggering
endpoints (activation, password forgot, password reset) SHALL be rate-limited
under a key namespace disjoint from login protection, before any database or
outbox write.

#### Scenario: Repeated failures trigger a temporary lockout (AC-F64-03)
- **WHEN** consecutive failed attempts exceed the configured threshold
- **THEN** login is temporarily blocked, a security event is recorded, and eligibility returns after the cooldown window

#### Scenario: Dispatch endpoints are rate-limited with generic responses (H-1, SEC-05)
- **WHEN** repeated requests to `/activate`, `/password/forgot` or `/password/reset` exceed the dispatch threshold for an IP or identifier
- **THEN** further dispatches are suppressed before any account lookup, database write or outbox insert, and the response remains generic without revealing account state

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · AC-F64-03 · SEC-04, SEC-05 · audit §4.1 H-1 · code: `backend/src/modules/auth/auth.account.service.ts`, `backend/src/infrastructure/auth/redis-login-protection.store.ts`_

### Requirement: [FR-222] Mandatory MFA for administrative and coordinator roles
The system SHALL enforce MFA completion for Platform Admin, Institutional Admin
and Project Coordinator accounts before protected functionality is reachable.

#### Scenario: Admin or coordinator blocked until MFA verified (AC-F64-02)
- **WHEN** a Platform Admin, Institutional Admin or Project Coordinator authenticates with a valid password
- **THEN** protected routes stay blocked until MFA verification succeeds

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · AC-F64-02 · SEC-06 · code: `backend/src/modules/auth/auth.service.ts`, `auth.totp.ts`_

### Requirement: [FR-223] Time-limited password recovery
The system SHALL provide self-service password recovery through a time-limited,
single-use token delivered by the transactional email path.

#### Scenario: Valid reset token is single-use
- **WHEN** a user requests recovery and submits a valid, unexpired token
- **THEN** the password is replaced and the token can no longer be reused

_Note: Institutional-Admin-assisted recovery and lockout clearing (FR-223, F-13/F-14) are not implemented yet._
_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · FR-223 · SEC-08, F-71 · code: `backend/src/modules/auth/auth.account.service.ts`_

### Requirement: [FR-224] Credential and MFA secret protection
The system SHALL store password hashes and MFA seeds with strong hashing or
encryption and SHALL never expose them in logs or API responses. Enrollment
SHALL be refused for an account whose MFA enrollment is already active, so an
existing seed can never be silently replaced.

#### Scenario: Secrets stay out of responses and logs
- **WHEN** credentials, password hashes or MFA seeds are persisted or handled
- **THEN** they use Argon2id / AES-256-GCM protection and never appear in logs or response bodies

#### Scenario: Re-enrollment of an enrolled account is refused (C-1)
- **WHEN** a session attempts `POST /api/v1/auth/mfa/enroll` for an account whose MFA enrollment is already active
- **THEN** the request is rejected before any seed generation or repository write, and the previously stored seed remains valid

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · FR-224 · SEC-18, SEC-20 · audit §4.1 C-1 · code: `backend/src/modules/auth/auth.service.ts`_

### Requirement: [FR-225] Session issuance binds actor context
The system SHALL issue a server-verifiable session on successful authentication
binding user, institution, MFA state, active role and coordinator scope.

#### Scenario: Authenticated session carries scoped context
- **WHEN** authentication succeeds
- **THEN** the issued session binds the user ID, institution ID, MFA state, active role and any coordinator programme/session scope

_Source: `docs/clario_mvp_feature_specification5.md` §F-65 · FR-225 · BR-03 · code: `backend/src/modules/auth/auth.service.ts`_

### Requirement: [FR-226] Role-based inactivity timeout
The system SHALL invalidate sessions that exceed their role-configured
inactivity threshold.

#### Scenario: Inactive coordinator session expires (AC-F65-01)
- **WHEN** no interactive activity occurs beyond the configured inactivity timeout
- **THEN** the server invalidates the session and the next request requires re-authentication

_Source: `docs/clario_mvp_feature_specification5.md` §F-65 · AC-F65-01 · SEC-07 · code: `backend/src/modules/auth/auth.service.ts`_

### Requirement: [FR-227] Immediate server-side session revocation
The system SHALL revoke all active sessions for a user on logout, deactivation,
password change, institution suspension, or role/scope revocation.

#### Scenario: Deactivation or suspension terminates sessions (AC-F65-02)
- **WHEN** a user logs out, is deactivated, changes password, loses a role/scope, or their institution is suspended
- **THEN** every active session for that user is revoked server-side before the next request is honoured

_Source: `docs/clario_mvp_feature_specification5.md` §F-65 · AC-F65-02 · BR-01 · code: `backend/src/modules/auth/auth.service.ts`_
