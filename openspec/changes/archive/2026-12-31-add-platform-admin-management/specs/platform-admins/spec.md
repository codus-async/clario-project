# Platform Admins Specification — Delta for add-platform-admin-management

## ADDED Requirements

### Requirement: [FR-018] Invite a Platform Admin by name and email
The system SHALL let a verified Platform Admin invite a new Platform Admin by
full name and email, creating an `INVITED` account with `mfa_required = TRUE`
and a time-limited single-use activation token delivered via the transactional
outbox (F-71), with the invitation audited (BR-28) in the same transaction.
The env-driven bootstrap command SHALL create the first such admin the same
way and SHALL no-op when an `ACTIVE` or `INVITED` platform admin exists.

#### Scenario: Invitation creates an invited admin and queues email (AC-F05-01)
- **WHEN** a verified Platform Admin invites a new admin by name and email
- **THEN** an `INVITED` platform-admin row, a `PLATFORM_ADMIN_INVITATION` outbox event and a `PLATFORM_ADMIN_INVITED` audit entry are written atomically

#### Scenario: Duplicate email rejected
- **WHEN** the invited email already belongs to any account (platform or tenant)
- **THEN** the request is rejected with `400 VALIDATION_ERROR` and an `email` field error, so login identifiers stay unambiguous

#### Scenario: Bootstrap is idempotent
- **WHEN** the bootstrap command runs while an `ACTIVE` or `INVITED` platform admin exists
- **THEN** it creates nothing, sends nothing, and reports the no-op

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-018 · AC-F05-01 · BR-28 · code: `backend/src/modules/platform`_

### Requirement: [FR-019] Mandatory MFA before platform access
The system SHALL require a Platform Admin to complete MFA enrolment and
verification (SEC-06) before any platform-admin functionality is reachable.

#### Scenario: Invitee must enrol MFA after activation (AC-F05-01)
- **WHEN** an invited admin activates, logs in, and calls a platform route before MFA enrolment/verification
- **THEN** the PEP rejects the request; after enrolment and verification the same route succeeds

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-019 · AC-F05-01 · SEC-06 · code: `backend/src/modules/access-control`, `backend/src/modules/auth`_

### Requirement: [FR-020] Deactivate another Platform Admin and revoke sessions
The system SHALL let a Platform Admin deactivate another platform-admin
account, immediately revoking all of its sessions (F-65), clearing any
pending invitation token, and auditing the change (BR-28).

#### Scenario: Deactivation revokes sessions
- **WHEN** a verified Platform Admin deactivates another admin with live sessions
- **THEN** the account becomes `DEACTIVATED`, its session rows are revoked and runtime session state dropped, and a `PLATFORM_ADMIN_DEACTIVATED` audit entry is written

#### Scenario: Unknown or non-platform target
- **WHEN** the target id does not reference a platform admin
- **THEN** the request is rejected with `404 RESOURCE_NOT_FOUND`

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-020 · BR-28 · code: `backend/src/modules/platform`_

### Requirement: [FR-021] Prevent self-deactivation and last-admin lockout
The system SHALL prevent a Platform Admin from deactivating their own
account or the last remaining `ACTIVE` Platform Admin account.

#### Scenario: Self-deactivation blocked (AC-F05-02)
- **WHEN** a Platform Admin attempts to deactivate their own account
- **THEN** the action is blocked with an error stating administrators cannot deactivate their own account

#### Scenario: Last active admin protected
- **WHEN** deactivating the target would leave zero `ACTIVE` platform admins
- **THEN** the action is blocked and the account stays `ACTIVE`

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-021 · AC-F05-02 · DAT-01 · code: `backend/src/modules/platform`_
