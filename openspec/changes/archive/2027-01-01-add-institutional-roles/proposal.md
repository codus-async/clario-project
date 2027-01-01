## Why

Slice 3 Steps 2–3 shipped institutional user creation with initial roles
(F-13), but an Institutional Admin still cannot change a user's roles after
creation: FR-045 requires assign/revoke of the five institutional roles,
FR-046 the Student/staff compatibility rule, FR-047 strict role-context
separation, and FR-048 immediate mandatory MFA on Institutional Admin /
Project Coordinator assignment. This is Slice 3 Step 4; coordinator
appointments and supervisor records (F-15/F-16) are the following step.

## What Changes

- `PUT /institution/users/{user_id}/roles` (Module B, IA + verified MFA, own
  tenant from session only): **full replacement** of the user's institutional
  role set — the body is `{ "roles": [...] }`, the complete desired set, so
  the operation is idempotent and assign/revoke are the diff against the
  current set. The set must be non-empty (a roleless account cannot sign in;
  removing all access is deactivation, F-13), duplicate-free, institutional
  roles only (never `PLATFORM_ADMIN`), and `STUDENT` never combined with
  staff/admin roles (FR-046). Converting a student to staff (or staff to
  student) is a replacement with the new set, subject to the guards below.
- Revocation flips `user_role_assignments.status` to `ARCHIVED` with
  `revoked_at`; re-assigning reactivates the same row (`assigned_by` /
  `assigned_at` refreshed, `revoked_at` cleared). No hard deletes, history
  preserved.
- Assigning `INSTITUTIONAL_ADMIN` or `PROJECT_COORDINATOR` sets
  `users.mfa_required` immediately (FR-048); revoking MFA-mandatory roles
  never clears it (sticky, approved Slice 3 default).
- Guards, all under the per-institution lifecycle advisory lock so concurrent
  demotions cannot both succeed: an IA cannot remove their own IA role;
  the last `ACTIVE` IA cannot be demoted; `PROJECT_COORDINATOR` cannot be
  removed while active coordinator appointments exist (F-15 table already
  exists); `PROJECT_SUPERVISOR` cannot be removed while a supervisor record
  is `AVAILABLE` or `UNAVAILABLE_ON_LEAVE` (an `INACTIVE` record does not
  block). The actor's own IA assignment is re-checked inside the lock.
  Cross-tenant targets read as 404.
- Role changes are allowed for `INVITED` users (correcting initial roles
  before activation) and rejected for `DEACTIVATED` users (history is
  preserved; there is no reactivation endpoint yet).
- Session effect (FR-227): any role removal, or granting an MFA-mandatory
  role, revokes the target's DB sessions in the same transaction
  (`ROLE_REVOKED`) and drops the Redis copies after commit, so a revoked
  role loses access immediately and a newly granted IA/Coordinator must
  re-authenticate through the MFA gate. Pure additions of non-mandatory
  roles are picked up at next login (existing F-65 behaviour) and cannot be
  exercised before then. An unchanged set is a no-op: no audit record, no
  session revocation.
- One `INSTITUTIONAL_USER_ROLES_UPDATED` audit record per effective change,
  in-transaction, carrying before/after role sets, added/removed roles,
  `mfa_required` and revoked-session count (BR-28, AC-F82-01).
- Shared DTOs in `@clario/shared-contracts`; the route sits under the
  already-classified `/api/v1/institution/users` PEP prefix (pinned by
  test), and role-context separation tests pin FR-047: an IA+Supervisor
  account in IA context still cannot reach confidential routes, and the
  active-role header cannot claim a role not held.

## Capabilities

### Modified Capabilities

- `roles`: FR-045 assign/revoke, FR-046 compatibility, FR-047 context
  separation (assignment side), FR-048 MFA trigger + sticky flag.
- `audit`: new `INSTITUTIONAL_USER_ROLES_UPDATED` action code.

## Non-goals

- Coordinator appointments / supervisor records (Step 5) — this step only
  enforces removal guards against their existing tables. Granting
  `PROJECT_COORDINATOR` without an appointment, or `PROJECT_SUPERVISOR`
  without a supervisor record, is allowed; the role alone grants no scoped
  access (BR-03 appointment / F-16 eligibility still gate exercise).
- User reactivation, recovery-assist rate limiting (recorded pre-production
  follow-ups), client UI. Database schema/migration changes — none needed.

## Decisions where the baseline is silent

- User-approved defaults (Slice 3 plan, decisions 4 and 7): self/last-IA
  protection including removing own IA role and demoting the last active
  IA; `mfa_required` sticky on revocation.
- PUT is full replacement of a non-empty role set (idempotent), not
  assign/revoke lists; empty set rejected.
- `INVITED` users may be re-roled; `DEACTIVATED` users may not.
- Supervisor-role removal is blocked only while the supervisor record is
  not `INACTIVE`; Step 5 must auto-grant the role again if it reactivates
  eligibility for a user who no longer holds it.
- Session revocation on any removal or MFA-mandatory grant (FR-227 read
  strictly, plus BR-25: a newly granted IA must not keep a pre-grant
  academic session that could reach confidential records).
