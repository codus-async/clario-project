## Why

Slice 3 (institutional administration, F-09–F-16) has no endpoints yet: an
Institutional Admin cannot build the academic hierarchy (Faculty →
Department → Programme) or Academic Sessions that users, coordinator
appointments (F-15) and Slice 4 project registration stand on. The models,
RLS, PEP, MFA gating and audit writer already exist; this step adds the
Module B structure surface (F-09–F-12, FR-025–FR-037).

## What Changes

- Institution (Module B, IA + verified MFA, own tenant from session only):
  `GET /institution/profile`, `PATCH /institution/timezone` (FR-036, IANA
  validated).
- Faculties `GET|POST /institution/faculties`, `PATCH .../{id}` — name/code
  unique per institution (citext code + case-insensitive name index in DB,
  service pre-checks for field errors), archive blocked with active
  Departments (FR-025–FR-027, AC-F09-01…03).
- Departments `GET|POST`, `PATCH .../{id}` — parent Faculty must be ACTIVE,
  reassign parent within tenant (denormalised programme `faculty_id`
  cascades), archive blocked with active Programmes (FR-028–FR-030).
- Programmes `GET|POST`, `PATCH .../{id}` — parent Department ACTIVE,
  `faculty_id` derived from the Department, never client-supplied; archive
  blocked with active Coordinator appointments or projects in an ACTIVE
  session (FR-031–FR-033; the projects check is written against the table
  and cannot fire until Slice 4 creates projects).
- Academic sessions `GET|POST`, `POST .../{id}/status` — label unique per
  institution, `end_date > start_date`, transitions UPCOMING → ACTIVE →
  CLOSED only; multiple ACTIVE sessions and overlapping ranges allowed;
  CLOSED is terminal (no reopen) and records `closed_at`/`closed_by`
  (FR-034–FR-037). Closed-session read-only enforcement (AC-F12-03) lands
  with the Slice 4 write routes.
- Audit codes per mutation, written in-transaction (F-82); shared DTOs in
  `@clario/shared-contracts`; every new route explicitly classified
  non-confidential in the PEP (F-18 groundwork).

## Capabilities

### New Capabilities

- `institution-structure`: FR-025–FR-037

### Modified Capabilities

- `audit`: new faculty/department/programme/session/timezone action codes.
- `access-control`: explicit non-confidential classification for the new
  `/institution/*` structure routes.

## Non-goals

- Institutional users/roles/coordinators/supervisors (F-13–F-16, later
  Slice 3 steps). Client UI. Database schema/migration changes — none
  needed (name/code uniqueness is already DB-enforced).

## Decisions where the baseline is silent

- User-approved defaults (Slice 3 plan, decision 6): multiple ACTIVE
  sessions and overlapping date ranges allowed; CLOSED never reopens.
- A session cannot be created directly as CLOSED, nor jump UPCOMING →
  CLOSED; it must be activated first so `closed_at`/`closed_by` are always
  recorded by the status endpoint.
- Programme department reassignment is supported on PATCH (symmetric with
  department faculty reassignment, FR-030), with `faculty_id` re-derived.
- Codes are canonicalised to upper case on write (citext storage), matching
  the F-02 plan-code precedent.
