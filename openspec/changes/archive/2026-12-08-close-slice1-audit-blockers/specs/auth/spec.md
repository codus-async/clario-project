# Auth Specification — Delta for close-slice1-audit-blockers

## MODIFIED Requirements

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

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · AC-F64-03 · SEC-04, SEC-05 · audit §4.1 H-1 · code: `backend/src/modules/auth/auth.account.service.ts`, `backend/src/infrastructure/auth/redis-login-protection.store.ts`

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

_Source: `docs/clario_mvp_feature_specification5.md` §F-64 · FR-224 · SEC-18, SEC-20 · audit §4.1 C-1 · code: `backend/src/modules/auth/auth.service.ts`
