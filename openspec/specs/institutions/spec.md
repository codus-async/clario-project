# institutions Specification

## Purpose
Platform-admin management of institutional tenants (Clario F-01): creation with
onboarding, the tenant directory and metadata detail, status transitions
(activate, suspend, terminate), and restricted archive-export initiation. Every
write is captured by the append-only audit log (F-82).
## Requirements
### Requirement: [FR-001] Create and manage institutional tenant records
The system SHALL let a Platform Admin create an isolated institutional tenant
and update its metadata, enforcing unique name and code, a valid IANA timezone
(default `Africa/Lagos`), and valid primary contact details.

#### Scenario: Platform Admin creates an isolated tenant (AC-F01-01)
- **WHEN** a verified Platform Admin submits a unique name and code, a valid timezone and contact email
- **THEN** the tenant is created with the default/admin-supplied timezone and the response carries the new institution

#### Scenario: Duplicate code rejected case-insensitively (AC-F01-02)
- **WHEN** an institution with code `UNILAG` exists and the request uses `unilag`
- **THEN** the request is rejected with `400 VALIDATION_ERROR` and a `code_slug` field error

#### Scenario: Duplicate name rejected case-insensitively (FR-001)
- **WHEN** an institution name already exists under a different case
- **THEN** the request is rejected with `400 VALIDATION_ERROR` and a `name` field error

#### Scenario: Invalid create fields rejected (AC-F01-01)
- **WHEN** the timezone is not a valid IANA zone or the contact email is malformed
- **THEN** the request is rejected with `400 VALIDATION_ERROR` field errors

#### Scenario: Metadata update validated and audited (FR-001)
- **WHEN** a Platform Admin patches name, contact or timezone
- **THEN** uniqueness excludes the institution itself and the previous and resulting values are audited

#### Scenario: Unknown institution (D2)
- **WHEN** any id-addressable institution endpoint receives an unknown id
- **THEN** the request is rejected with `404 RESOURCE_NOT_FOUND`

_Source: `docs/clario_mvp_feature_specification1.md` §F-01 · FR-001 · AC-F01-01, AC-F01-02 · BR-01, BR-NEW-01 · code: `backend/src/modules/platform`_

### Requirement: [FR-002] Provision the tenant boundary and initial Institutional Admin
On creation the system SHALL provision the tenant-scoped initial Institutional
Admin account, its role assignment, and a single-use onboarding invitation in
strict isolation, atomically with the tenant.

#### Scenario: Creation provisions an invited Institutional Admin (AC-F01-01)
- **WHEN** the tenant is created
- **THEN** an `INVITED` user holding `INSTITUTIONAL_ADMIN` exists for that tenant and an onboarding invitation is queued through the transactional outbox

#### Scenario: Invitation is a hashed single-use credential (AC-F01-01)
- **WHEN** the invitation is persisted
- **THEN** only its digest and expiry are stored and the outbox payload carries the encrypted token envelope, never a plaintext token

#### Scenario: Invited admin is issued a provisional institutional ID (D10)
- **WHEN** the initial Institutional Admin is provisioned
- **THEN** their `institutional_id_number` is the deterministic provisional value `${code_slug}/ADMIN/0001`, satisfying `chk_platform_vs_tenant_user` until institutional-user management can set the real staff ID

#### Scenario: Creation is atomic (AC-F01-01)
- **WHEN** any step of provisioning fails
- **THEN** the tenant, user, role, outbox event and audit entry are all rolled back

_Source: `docs/clario_mvp_feature_specification1.md` §F-01 · FR-002 · AC-F01-01 · BR-01, F-71 · code: `backend/src/modules/platform`, `backend/src/infrastructure/audit`_

### Requirement: [FR-003] Transition institution account status
The system SHALL transition an institutional account among `PENDING_ACTIVATION`,
`ACTIVE`, `SUSPENDED` and `PENDING_TERMINATION`, requiring a reason for
suspension and pending termination and rejecting no-ops and unsupported targets.

#### Scenario: Suspend with a reason (AC-F01-03)
- **WHEN** a Platform Admin sets `SUSPENDED` with a valid reason
- **THEN** the status changes, `PENDING_TERMINATION`-timing fields stay consistent, and an audit record captures the previous and new status

#### Scenario: Reason is mandatory (AC-F01-03)
- **WHEN** `SUSPENDED` or `PENDING_TERMINATION` is requested without a 10–500 character reason
- **THEN** the request is rejected with `400 VALIDATION_ERROR`

#### Scenario: Transition matrix (FR-003)
- **WHEN** the target equals the current status, or the target is `TERMINATED`
- **THEN** the request is rejected with `400 VALIDATION_ERROR`

#### Scenario: Termination is initiated and rescinded (FR-003)
- **WHEN** the account enters `PENDING_TERMINATION` and later returns to `ACTIVE` before termination
- **THEN** `termination_initiated_at` is stamped on entry and cleared on rescind

_Source: `docs/clario_mvp_feature_specification1.md` §F-01 · FR-003 · AC-F01-03 · BR-28 · code: `backend/src/modules/platform`_

### Requirement: [FR-004] Suspension blocks access and revokes sessions
When an institution is suspended the system SHALL immediately block its users'
academic and administrative operations and revoke their active sessions, except
permitted billing/account-resolution access.

#### Scenario: Suspension revokes active sessions (AC-F01-03)
- **WHEN** an `ACTIVE` institution is suspended
- **THEN** its active sessions are revoked in the same transaction and later requests fail with `TENANT_SUSPENDED_F01`

_Source: `docs/clario_mvp_feature_specification1.md` §F-01 · FR-004 · AC-F01-03 · BR-01, SEC-09, F-65, F-66 · code: `backend/src/modules/platform`, `backend/src/modules/auth/auth.service.ts`_

### Requirement: [FR-005] Institutional tenant directory
The system SHALL provide a searchable, filterable, paginated directory of
institutions with name, code, account status, subscription status, active user
count and creation timestamp.

#### Scenario: Directory search, filter and paginate (FR-005)
- **WHEN** a Platform Admin lists institutions with a search term, a status filter and a page limit
- **THEN** matching institutions are returned with accurate active-user counts and a next cursor

#### Scenario: Subscription data is null until F-02/F-03 (FR-005)
- **WHEN** the directory or detail is returned before subscription management ships
- **THEN** subscription status and capacity are explicit nulls, not fabricated values

_Source: `docs/clario_mvp_feature_specification1.md` §F-01 · FR-005 · SCA-02 · code: `backend/src/modules/platform`_

### Requirement: [FR-006] Initiate an institutional archive export
The system SHALL let a Platform Admin initiate an asynchronous full institutional
archive export (structured records, project metadata, documents, audit logs) for
portability or pre-termination recovery.

#### Scenario: Export initiation is queued (FR-006)
- **WHEN** a Platform Admin requests an export for an existing institution with a support reference and justification
- **THEN** the request is accepted asynchronously and an export job is recorded through the transactional outbox

_Source: `docs/clario_mvp_feature_specification1.md` §F-01 · FR-006 · PROP-05, NFR-BKP, OD-10 · code: `backend/src/modules/platform`_

### Requirement: [FR-023] Platform Admin visibility is limited to operational metadata
The system SHALL restrict Platform Admin visibility of a tenant to operational,
structural and subscription metadata, aggregate user counts and health metrics.

#### Scenario: Detail exposes metadata only (AC-F08-01)
- **WHEN** a Platform Admin reads one institution
- **THEN** the response contains structural counts and metadata but no proposals, project documents, feedback, discussions or grades

_Source: `docs/clario_mvp_feature_specification1.md` §F-08 · FR-023 · SEC-15 · code: `backend/src/modules/platform`_

### Requirement: [FR-024] Support access requires a reference, justification and audit
Where a Platform Admin executes restricted export access on behalf of an
institution, the system SHALL require an explicit support reference and
justification and record an immutable high-priority audit entry visible to that
institution's Institutional Admin.

#### Scenario: Missing reference or justification rejected (AC-F08-02)
- **WHEN** an export is requested without a valid support reference or justification
- **THEN** the request is rejected with `400 VALIDATION_ERROR`

#### Scenario: Support access is audited to the tenant (AC-F08-02)
- **WHEN** an export is accepted
- **THEN** an immutable audit entry bound to the institution records the actor, reference and justification

_Source: `docs/clario_mvp_feature_specification1.md` §F-08 · FR-024 · AC-F08-02 · SEC-16, NFR-AUD · code: `backend/src/modules/platform`, `backend/src/infrastructure/audit`_

