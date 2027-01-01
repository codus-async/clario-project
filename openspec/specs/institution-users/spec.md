# Institution Users Specification

## Purpose

Behavioral index for institutional user management (Clario F-13): the
single-user lifecycle an Institutional Admin runs inside their own tenant —
invite with initial roles under subscription capacity (individually or by
atomic bulk CSV import with dry-run preview), profile and guardian-consent
maintenance, deactivation with session revocation, and recovery assist.
Role assign/revoke (F-14) shipped in Slice 3 Step 4 and is indexed in the
`roles` capability; coordinator appointments and supervisor records
(F-15/F-16) are the remaining Slice 3 step; the normative requirements live in
`/docs`, this file records only what shipped.

## Requirements

### Requirement: [FR-038] Institutional user creation with initial role
The system SHALL let an Institutional Admin create institutional users in
their own institution individually or by atomic bulk CSV import (full name,
email, institutional ID, optional primary department by code, one or more
initial institutional roles — never PLATFORM_ADMIN, STUDENT never mixed with
staff/admin roles), with a dry-run validation preview that writes nothing,
audited (BR-28).

#### Scenario: User created and invited (AC-F13-01)
- **WHEN** an Institutional Admin within capacity creates a user
- **THEN** an `INVITED` user scoped to the institution is saved with its
  initial role assignments, an activation email is queued on the outbox,
  and an `INSTITUTIONAL_USER_CREATED` audit entry is written in the same
  transaction

#### Scenario: Valid CSV imported atomically (AC-F13-01)
- **WHEN** an Institutional Admin within capacity uploads a valid CSV
  (≤1,000 rows, ≤2 MiB) to `POST /institution/users/bulk-import`
- **THEN** every user is created `INVITED` with initial role assignments,
  one activation email per user is queued on the outbox, and one
  `INSTITUTIONAL_USERS_BULK_IMPORTED` audit entry records the batch in the
  same transaction

#### Scenario: Dry-run preview and atomic rejection
- **WHEN** the admin uploads with `?dry_run=true`, or confirms a file with
  any invalid row (duplicate email/ID, unknown or archived department code,
  incompatible roles, guardian inconsistency)
- **THEN** a per-row error report with physical line numbers is returned
  and no user, role, outbox or audit row is written

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-038 · AC-F13-01 · code: `backend/src/modules/institution`_

### Requirement: [FR-039] Subscription capacity gate
The system SHALL reject user creation or bulk import that would exceed the
institution's contracted user capacity or the 5,000-user MVP ceiling,
counting ACTIVE and INVITED users, race-safely under concurrent creates and
imports, with capacity assessed for the entire import batch.

#### Scenario: Capacity boundary (AC-F13-03)
- **WHEN** an institution is at its contracted capacity (or 5,000 users)
  and the Institutional Admin creates another user
- **THEN** the request is rejected with a capacity validation error and no
  user, role, outbox or audit row is written

#### Scenario: Batch capacity boundary (AC-F13-03)
- **WHEN** importing the whole CSV would exceed contracted capacity (or
  5,000 users), in dry-run or confirm mode
- **THEN** the batch is rejected with a capacity error in the report and
  nothing is imported

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-039 · AC-F13-03 · code: `backend/src/modules/institution`_

### Requirement: [FR-040] Onboarding invitation email
The system SHALL queue a time-limited (72h) activation invitation through
the transactional outbox on user creation and on resend, and SHALL mark MFA
mandatory immediately when an initial role is Institutional Admin or Project
Coordinator.

#### Scenario: Invitation queued, token digest only at rest
- **WHEN** a user is created or their invitation is resent
- **THEN** only the token digest is stored on the user, the raw token
  travels as an encrypted outbox envelope, and any previous invitation link
  stops working

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-040 · code: `backend/src/modules/institution`, `backend/src/infrastructure/outbox`_

### Requirement: [FR-041] Under-18 guardian consent record
The system SHALL record guardian name, guardian email and consent
verification status for under-18 users, defaulting to
`PENDING_VERIFICATION`, without blocking creation or activation (OD-22).

#### Scenario: Minor created with pending consent
- **WHEN** an Institutional Admin creates an under-18 student with guardian
  details
- **THEN** the user is created `INVITED` with the guardian record stored,
  and turning 18 later clears the guardian data to `NOT_REQUIRED_ADULT`

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-041 · code: `backend/src/modules/institution`_

### Requirement: [FR-042] User profile update
The system SHALL let an Institutional Admin update a user's full name, email,
institutional ID and department affiliation within their tenant, logging the
change in the audit log; email uniqueness is global and institutional ID
uniqueness is per institution.

#### Scenario: Email correction reissues a pending invitation
- **WHEN** an Institutional Admin changes an `INVITED` user's email
- **THEN** outstanding reset links are invalidated, a fresh invitation is
  queued to the new address, and an `INSTITUTIONAL_USER_UPDATED` audit entry
  records before/after state

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-042 · code: `backend/src/modules/institution`_

### Requirement: [FR-043] User deactivation with session revocation
The system SHALL let an Institutional Admin deactivate a user in their
tenant, immediately revoking database and runtime sessions and clearing live
credentials while preserving role assignments and academic/audit history;
self-deactivation and deactivating the last active Institutional Admin are
blocked.

#### Scenario: Deactivation kills a live session (AC-F13-02)
- **WHEN** an Institutional Admin deactivates an `ACTIVE` user with an open
  session
- **THEN** the user becomes `DEACTIVATED`, the session row is revoked with
  reason `INSTITUTIONAL_USER_DEACTIVATED`, the runtime session state is
  dropped, and historical records remain intact

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-043 · AC-F13-02 · code: `backend/src/modules/institution`_

### Requirement: [FR-044] Recovery assist
The system SHALL let an Institutional Admin trigger a password-reset email
or clear a temporary login lockout for an `ACTIVE` user in their tenant, and
resend the activation invitation for an `INVITED` user, audited.

#### Scenario: Reset email queued and lockout cleared
- **WHEN** an Institutional Admin requests recovery assist for a locked-out
  active user
- **THEN** a single-use reset token is stored as a digest, the reset email
  is queued on the outbox, the identifier lockout counters are cleared, and
  an `INSTITUTIONAL_USER_RECOVERY_ASSISTED` audit entry is written

_Source: `docs/clario_mvp_feature_specification1.md` §F-13 · FR-044 · code: `backend/src/modules/institution`_
