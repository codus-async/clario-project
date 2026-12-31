## Context

Normative behavior lives in /docs (REST §3 Module A, FR-001..006/023/024,
FR-230, FR-281/282, schema.sql). This file records only the implementation
decisions those baselines leave open. Conflict rule: /docs wins.

## Decisions

### D1 — Platform-admin enforcement lives in the PEP, not per-route middleware
Add `evaluatePlatformAdminPath(context, path)` to `pep.policy.ts` keyed on the
existing `isPlatformAdminPath()`, and call it in `pep.middleware.ts` after the
role-header gate and before the MFA gate. Rationale: REST §3 makes
`active_role = PLATFORM_ADMIN` a path-level invariant; a Platform Admin without
MFA must still receive `MFA_ENROLLMENT_REQUIRED`, while an Institutional Admin
or Coordinator receives `403 OUT_OF_ASSIGNMENT_SCOPE` (the documented 403 with
role-boundary semantics; AC-F01-04 only requires 403).

### D2 — Unknown institution returns 404 (contract gap)
No 404 code exists in REST §1.3 or `ERROR_CODES`. Add `RESOURCE_NOT_FOUND`
(404) to the REST catalogue and `ERROR_CODES`/`ERROR_METADATA`; all four
id-addressable endpoints return it for an unknown id. Approved by the user.

### D3 — Provision the initial Institutional Admin inside the create transaction
One `withTenantTransaction` for platform work (`institutionId: null`,
`isPlatformAdmin: true`, `activeRole: PLATFORM_ADMIN`):
1. insert `institutions` row (defaults; explicit `created_at`/`updated_at`);
2. bind the new tenant (`set_config('app.current_institution_id', <new id>, true)`)
   so the RLS-protected writes below succeed;
3. insert `users` (`account_status = INVITED`, `is_platform_admin = false`,
   `institution_id = <new id>`; `institutional_id_number` is the provisional
   value from D10), `invitation_token_hash = hashSingleUseToken(raw)`,
   `invitation_expires_at = now + 72h`;
4. insert `user_role_assignments` (`INSTITUTIONAL_ADMIN`, `assigned_by_user_id = actor`);
5. insert `transactional_outbox_events` (`INSTITUTION_ONBOARDING_INVITATION`,
   `aggregate_type = user`, payload with email/name/encrypted token envelope,
   AAD `${userId}|INSTITUTION_ONBOARDING_INVITATION`, expiry — same shape as the
   password-reset precedent);
6. `writeAuditLog(INSTITUTION_CREATED)`.
Any failure rolls everything back. 72h TTL is a constant until an env setting
exists. No BullMQ relay exists yet, so the outbox row is the F-71 handoff (as
for password reset); delivery is a later feature.

### D4 — Honest nulls for subscription data until F-02/F-03
`subscriptionStatus`/`maxUserCapacity` become nullable in `InstitutionTenantDto`
and in F-01 responses; `activeUserCount` is a real `users` count
(`account_status = ACTIVE`); detail returns `subscription: null`. Placeholder
plans would misstate billing. Approved by the user.

### D5 — Status transition matrix
Permitted: any transition among `PENDING_ACTIVATION`, `ACTIVE`, `SUSPENDED`,
`PENDING_TERMINATION` except a same-status no-op; `PENDING_ACTIVATION →
PENDING_TERMINATION` is allowed. `reason` is mandatory (10–500 chars) for
`SUSPENDED` and `PENDING_TERMINATION`. Entering `PENDING_TERMINATION` stamps
`termination_initiated_at`; leaving it for `ACTIVE` clears it (rescind,
FR-003/OD-10). `TERMINATED` is not reachable through this endpoint; reject with
`400 VALIDATION_ERROR`. Approved by the user.

### D6 — Audit writer is a plain INSERT
The `trg_compute_audit_hash_chain` trigger computes `previous_row_hash`/
`row_integrity_hash`; the writer passes only actor/action/target/before-after/
justification/outcome and never sequence or hash columns. Action codes:
`INSTITUTION_CREATED`, `INSTITUTION_METADATA_UPDATED`,
`INSTITUTION_STATUS_CHANGED`, `INSTITUTION_ARCHIVE_EXPORT_REQUESTED`.

### D7 — Export initiation has no export table
`POST …/exports` validates the mandatory `support_request_reference` +
`justification`, writes `INSTITUTION_ARCHIVE_EXPORT_REQUESTED` audit (with
justification) and an outbox event whose payload carries the requester,
reference, justification, `requested_at_utc` and `expires_at_utc` (24h), then
returns `202` with the outbox id as `export_request_id`. Time-limited support
*access* sessions beyond this are out of scope (FR-024 recorded, not a session
model).

### D8 — Wire shapes
Domain fields are snake_case (existing `/auth/*` style, REST examples).
Pagination query reuses the shared `cursorPaginationQuerySchema`
(`cursor`, `limit` 1..100, default 25); the meta is serialised as
`next_cursor`/`has_more`/`limit`. Cursor is the institution id with
`ORDER BY created_at DESC, id DESC`.

### D9 — Requests follow the REST payload, not the draft shared interfaces
`CreateInstitutionRequestDto` carries `initialPlanId`/`activateImmediately`,
which F-02/F-03 do not support yet; the REST §3 example uses `initial_status`.
The endpoint implements the REST shape and the shared reference interfaces are
corrected to match (also `support_request_reference`).

### D10 — Provisional institutional ID for the invited initial admin
`chk_platform_vs_tenant_user` requires every non-platform user to carry a
non-null `institutional_id_number`, but the F-01 create contract (REST §3) has
no field for the invited Institutional Admin's staff ID. Issue a deterministic
provisional value `${code_slug}/ADMIN/0001`, matching the repo's existing
`${CODE}/${TYPE}/${seq}` convention. It is unique per freshly created tenant
and SQL-safe; the real staff ID can replace it when institutional-user
management (F-04) ships. No schema or REST contract change. Approved by the
user.

## Risks

- Duplicate detection races: rely on the `LOWER(name)` and CITEXT unique
  indexes; map Prisma P2002 to `400 VALIDATION_ERROR` field errors.
- GUC rebinding inside one transaction must be tested against forced RLS.
- Audit actor IP must be derived from the request context, not the body.
