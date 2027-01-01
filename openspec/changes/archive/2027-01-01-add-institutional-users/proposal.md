## Why

Slice 3 Step 1 shipped the academic hierarchy (F-09–F-12), but an
Institutional Admin still cannot register the staff and students who use it:
there is no Module B user surface, no capacity enforcement against the
subscription (FR-039), and no invitation path for institutional users
(FR-040). This step adds the single-user lifecycle (F-13, FR-038–FR-044);
bulk CSV import, role assign/revoke and coordinator/supervisor records are
the following Slice 3 steps.

## What Changes

- Institution users (Module B, IA + verified MFA, own tenant from session
  only): `GET /institution/users` (search; filter by status, role,
  department; cursor pagination), `POST /institution/users`,
  `PATCH /institution/users/{id}`, `POST .../{id}/deactivate`,
  `POST .../{id}/recovery-assist` (FR-038–FR-044, AC-F13-01…03).
- Creation makes an `INVITED` user + initial role assignments (STUDENT never
  mixed with staff/admin roles, FR-046; IA/Coordinator initial roles set
  `mfa_required` immediately, FR-048) + a new
  `INSTITUTIONAL_USER_INVITATION` outbox event (72h activation TTL, F-71
  renderer registered), atomically with the audit record.
- Capacity gate: ACTIVE + INVITED counted under a per-institution advisory
  lock against `contracted_max_users`, never above the 5,000 ceiling; no
  subscription row means the ceiling alone binds (FR-039, AC-F13-03).
- Email uniqueness is global across all accounts (login resolves email
  across tenants); institutional ID uniqueness is per institution; both are
  citext-backed with service pre-checks for field errors.
- PATCH covers profile, institutional ID, department affiliation and
  under-18/guardian-consent fields (recorded, never blocking — OD-22). An
  email change kills outstanding reset links and reissues a pending
  invitation to the new address.
- Deactivation revokes DB + Redis sessions immediately, clears live
  credentials and preserves history (FR-043); self-deactivation and
  last-active-IA deactivation are blocked.
- Recovery-assist: password-reset email (same token/outbox shape as F-64)
  or login-lockout clear for ACTIVE users; invitation resend for INVITED
  users (REST has no resend endpoint).
- Audit codes per mutation, written in-transaction (F-82); shared DTOs in
  `@clario/shared-contracts`; `/institution/users` explicitly classified
  non-confidential in the PEP (F-18 groundwork).

## Capabilities

### New Capabilities

- `institution-users`: FR-038–FR-044

### Modified Capabilities

- `audit`: new institutional-user lifecycle action codes.
- `access-control`: explicit non-confidential classification for
  `/institution/users` routes.

## Non-goals

- Bulk CSV import (Step 3), role assign/revoke endpoint (Step 4),
  coordinator appointments / supervisor records (Step 5), reactivation
  (no REST endpoint), client UI. Database schema/migration changes — none
  needed (users/role/subscription models already exist).

## Decisions where the baseline is silent

- User-approved defaults (Slice 3 plan, decisions 1, 2, 4, 8): capacity
  counts ACTIVE + INVITED; duplicate emails rejected globally; self/last-IA
  deactivation blocked; guardian consent record-only pending OD-22.
- No subscription row: 5,000 ceiling only (F-03 precedent). Contracted
  capacity binds regardless of subscription status; PEP already gates
  expired-subscription writes.
- Initial roles are a list (`initial_roles`, shared DTO precedent), so a
  staff user can be created with e.g. Supervisor + Examiner in one call.
- Primary affiliation is department only: the schema has no programme
  column on `users`, so FR-038's "Department/Programme" is stored as
  department until a schema change is approved.
- A primary department must be ACTIVE and in-tenant; archived/foreign
  departments are rejected on create and update.
- Recovery-assist `action` is optional and inferred from account status
  (INVITED → resend, ACTIVE → password reset); issuing a reset also clears
  the identifier lockout so the link is usable.
