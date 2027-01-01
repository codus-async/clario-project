# Platform Admins Specification

## Purpose

Behavioral index for Platform Administrator Management (F-05) and the
env-driven first-admin bootstrap, as shipped. The normative requirements and
acceptance criteria live in `/docs`; this file records only what shipped and
points back by ID.

## Requirements

### Requirement: [FR-018] Invite and bootstrap Platform Admins
The system SHALL let a verified Platform Admin invite a new Platform Admin by
full name and email, and SHALL provision the first admin through an
idempotent env-driven bootstrap command that no-ops once an `ACTIVE` or
`INVITED` platform admin exists; invitations are `INVITED` accounts with a
time-limited single-use activation token delivered via the transactional
outbox and audited in the same transaction.

#### Scenario: Bootstrap then invite (AC-F05-01)
- **WHEN** the bootstrap command runs on a fresh deployment and later a verified admin invites another admin
- **THEN** each account is created `INVITED` with `mfa_required = TRUE`, a `PLATFORM_ADMIN_INVITATION` outbox event, and an audit entry; a second bootstrap run creates nothing

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-018 · AC-F05-01 · BR-28 · code: `backend/src/modules/platform/platform-admin.service.ts`, `backend/src/bootstrap-platform-admin.ts`_

### Requirement: [FR-019] Mandatory MFA before platform access
The system SHALL require Platform Admins to complete MFA enrolment and
verification (SEC-06) before platform routes are reachable.

#### Scenario: Pre-MFA session is blocked (AC-F05-01)
- **WHEN** a newly activated admin logs in and calls a platform route before MFA enrolment/verification
- **THEN** the PEP rejects the request; after enrolment and verification it succeeds

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-019 · AC-F05-01 · SEC-06 · code: `backend/src/modules/access-control`, `backend/src/modules/auth`_

### Requirement: [FR-020] Deactivate another Platform Admin
The system SHALL let a Platform Admin deactivate another platform-admin
account, immediately revoking its sessions and clearing any pending
invitation token, with an audit entry.

#### Scenario: Deactivation kills live sessions
- **WHEN** an admin with a live session is deactivated
- **THEN** the account is `DEACTIVATED`, session rows are revoked and runtime state dropped, and further requests/login fail

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-020 · BR-28 · code: `backend/src/modules/platform/platform-admin.service.ts`_

### Requirement: [FR-021] Self and last-admin protection
The system SHALL prevent self-deactivation and deactivation of the last
remaining `ACTIVE` Platform Admin.

#### Scenario: Self-deactivation blocked (AC-F05-02)
- **WHEN** an admin attempts to deactivate their own account, or the last active admin
- **THEN** the action is blocked with a validation error and the account stays unchanged

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-021 · AC-F05-02 · DAT-01 · code: `backend/src/modules/platform/platform-admin.service.ts`_
