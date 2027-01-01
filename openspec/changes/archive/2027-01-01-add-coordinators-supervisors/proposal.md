## Why

Slice 3 Steps 1–4 shipped institution structure (F-09–F-12), users (F-13)
and roles (F-14), but nobody can yet be scoped to coordinate a programme or
recorded as an eligible supervisor: FR-049–FR-052 require coordinator
appointments bound to one Programme + one Academic Session with auto-granted
role/MFA and immediate revocation, and FR-053–FR-055 require supervisor
records with eligibility status and auto-granted Supervisor role. This is
Slice 3 Step 5, the final Slice 3 step; F-17 oversight and full F-18 remain
deferred until projects exist (Slice 4).

## What Changes

- `GET|POST /institution/coordinator-appointments` and
  `POST /institution/coordinator-appointments/{id}/revoke` (Module B, IA +
  verified MFA, own tenant from session only). Create requires an ACTIVE
  non-student user, an ACTIVE Programme and an UPCOMING/ACTIVE Academic
  Session, all in-tenant (body-referenced cross-tenant IDs are field
  validation errors; path-referenced cross-tenant IDs read as 404). Each
  appointment binds exactly one (Programme, Session) pair (FR-050);
  multiple coordinators may share a pair (approved default — replacement is
  revoke + appoint, two audited actions), one user may hold separate
  appointments for separate pairs, and a duplicate ACTIVE appointment for
  the same user+pair is rejected.
- Appointment auto-grants `PROJECT_COORDINATOR` if absent (reactivating an
  archived assignment row) and sets sticky `mfa_required` immediately
  (FR-051), audited in-transaction (`COORDINATOR_APPOINTED`), with a
  `COORDINATOR_APPOINTMENT_NOTIFICATION` outbox event + email template
  naming the programme/session scope and mandatory MFA. Session effect
  follows Step 4: a newly granted Coordinator role or newly set
  `mfa_required` revokes the target's DB+Redis sessions (`ROLE_REVOKED`),
  including the actor's own on self-appointment; if role and flag were
  already present, sessions survive and the new scope is selectable via
  coordinator context switch.
- Revoke archives the appointment (`revoked_at`, optional
  `revocation_reason`), audited (`COORDINATOR_APPOINTMENT_REVOKED`), and
  immediately revokes sessions bound to that appointment (`SCOPE_REVOKED`,
  DB+Redis) with auth scope revalidation (FR-227) as backstop; other
  appointments of the same user stay usable. Revoking does **not** remove
  the Coordinator role — the IA removes it via F-14 once no active
  appointments remain (Step 4 guard); `mfa_required` is sticky either way.
  Already-revoked revoke is an idempotent no-op (no second audit, no
  email — FR-052 specifies no revocation notification). List filters:
  programme, session, user, status; cursor pagination as the users list.
- `GET|POST /institution/supervisors` and `PATCH /institution/supervisors/{id}`:
  one record per user (duplicate create rejected) capturing academic
  title/rank, ACTIVE in-tenant primary department, specialization tags
  (max 20, duplicate-free case-insensitively) and eligibility
  `AVAILABLE` / `UNAVAILABLE_ON_LEAVE` / `INACTIVE`, with
  `active_assigned_projects_count` on the wire. Create requires an ACTIVE
  non-student user (matching F-15's explicit ACTIVE rule and AC-F16-01's
  "Active staff user") and auto-grants `PROJECT_SUPERVISOR` (FR-054,
  reactivating an archived row; pure non-mandatory addition, no session
  revocation). Eligibility transitions are unrestricted; setting `INACTIVE`
  does not auto-remove the role (F-14 does, unblocked once INACTIVE), and
  returning to a non-INACTIVE status re-grants the role if it was removed
  meanwhile (Step 4 guard contract). Unchanged PATCH is a no-op with no
  audit. List filters: eligibility, department, user; cursor pagination.
- Every mutation runs under the same per-institution lifecycle advisory
  lock as F-13/F-14 (auto-grants serialize against concurrent role
  replacement/deactivation; actor IA assignment re-checked inside the
  lock), audit in-transaction, side effects via outbox only. Shared DTOs
  in `@clario/shared-contracts`; both prefixes explicitly classified
  non-confidential in the PEP and pinned by test. No schema changes.

## Capabilities

### New Capabilities

- `coordinator-appointments`: FR-049–FR-052 appointment lifecycle.
- `supervisors`: FR-053–FR-055 supervisor records and eligibility.

### Modified Capabilities

- `roles`: purpose note updated — appointments/records now shipped;
  auto-grant/re-grant contracts with F-14 guards recorded.

## Non-goals

- F-17 institutional project oversight (no projects until Slice 4) and full
  F-18 beyond existing PEP classification/denial groundwork.
- FR-053 permitted supervision programmes/departments: no model column
  exists, so it is deferred explicitly and the strict boundary schema
  rejects the field instead of silently dropping it. Cross-department
  supervision policy needs a schema decision before Slice 4 assignment.
- Supervisor workload limits (OD-04) and AC-F16-02 new-assignment blocking
  / reassignment flagging (F-24, Slice 4): here eligibility is stored and
  list-filterable only.
- Client UI, payments, archive-export worker, real email transport,
  recovery-assist rate limiting, user reactivation (recorded follow-ups).
  Database schema/migration changes — none needed.

## Decisions where the baseline is silent

- User-approved defaults (Slice 3 plan): multiple coordinators per
  (Programme, Session); `mfa_required` sticky; department-only affiliation.
- Revoking the last appointment retains the Coordinator role until F-14
  removal (the Step 4 guard already prevents removal while appointments
  exist; auto-removal on revoke would silently change role sets the IA did
  not ask to change). Already-revoked revoke is idempotent.
- Supervisor records require ACTIVE (not INVITED) staff; eligibility
  transitions any-to-any; INACTIVE keeps the role; create grants the role
  even when initial eligibility is INACTIVE (FR-054 "creating a record
  automatically ensures the role").
- Body-referenced cross-tenant IDs are validation errors, path-referenced
  ones 404 (Step 2/4 precedent); write responses carry
  `coordinator_role_granted` / `supervisor_role_granted` booleans.
