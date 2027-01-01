## Why

Slice 3 (F-09–F-16) is complete: institutions, structure, users, roles,
coordinator appointments and supervisor records exist, but no coordinator,
student or supervisor business surface does. Slice 4 (F-19–F-24 + F-27,
project registration and allocation) is the first slice with confidential
academic content, so F-18 stops being groundwork. This is Slice 4 Step 0,
the coordinator-module enabler from the approved Slice 4 plan: the shared
scope, guard, classification, authorization, audit/outbox and contract
machinery every later step builds on, with no business endpoints of its own.
All 15 Slice 4 plan defaults were approved by the user on 2027-01-01
(allocate-first ordering, zero schema changes, F-25-lite counts with F-26
limits deferred, FR-053 permitted programmes deferred again, F-17 oversight
deferred, and the rest as recorded in the plan).

## What Changes

- New `backend/src/modules/coordinator/` following the institution module
  shape (deps, types, scope, project access, audit helper, routes,
  dependencies), plus a `projects` router for the student/supervisor topic
  routes Steps 4–5 will fill. Both routers are mounted after the PEP at
  `/api/v1/coordinator` and `/api/v1/projects`; Step 0 adds no endpoints —
  unknown paths keep the existing 404 behaviour, and PEP denials on the new
  prefixes are the wiring proof.
- Coordinator scope loader (BR-03): the controller gate asserts
  `activeRole = PROJECT_COORDINATOR` (the PEP scope gate alone does not),
  and the loader re-reads the appointment inside the tenant transaction to
  get the authoritative (Programme, Session) — cached session names/labels
  are never trusted and programme/session are never accepted from path or
  body. A revoked/missing appointment fails closed with
  `403 OUT_OF_ASSIGNMENT_SCOPE` even if a stale session survives.
- Session-state write guard (AC-F12-03, FR-037): one shared helper every
  Slice 4 write passes through — UPCOMING and ACTIVE sessions are writable
  (approved decision 5), CLOSED is read-only
  (`409 CLOSED_ACADEMIC_SESSION_READ_ONLY`, pinned here), and the programme
  must be ACTIVE (`409 PROGRAMME_ARCHIVED`, pinned here). Reads stay open
  in closed sessions.
- PEP classification (F-18, BR-25): `/api/v1/coordinator/*`,
  `/api/v1/supervisor/*`, `/api/v1/student/*` and `/api/v1/examiner/*` are
  explicitly confidential, so IA/PA contexts (by full assigned-role set)
  are denied 403 + audit before any handler; `/projects/{id}/topic-proposals`
  was already confidential and its decision/alternative-response subpaths
  are pinned. The `/api/v1/projects` metadata rule stays non-confidential
  (FR-230) with the serializer constraint recorded: no
  `approved_topic_title`, topic status or other academic content may ever
  be exposed through it, and the per-project helper denies IA/PA roles
  regardless (decision 14: no IA project/cohort endpoint in Slice 4).
  Unknown routes remain fail-closed for admin contexts.
- Per-project authorization helper (SEC-11/SEC-12): resolves the caller's
  relationship to one project in-tenant — individual owner student, group
  member, designated submitter, assigned supervisor (ACTIVE supervision
  history row, so reassignment revokes immediately), or
  coordinator-of-scope (appointment programme/session must match the
  project) — and denies everyone else. Cross-tenant project ids read as
  404. A submitter-authority assertion raises
  `BR_08_DESIGNATED_SUBMITTER_ONLY` for non-designated group members.
- Audit codes for all of Slice 4 registered ahead of producers, plus a
  module audit helper that always passes `projectId`, programme/session
  scope and `isConfidentialAcademicPayload`; audit payloads carry
  IDs/status/counts only, never topic or feedback text (FR-280/FR-281).
- Outbox event types + email templates for every Slice 4 notification
  registered ahead of producers (an unknown event type wedges the relay,
  so producer and template must land together; registering early is safe):
  cohort registration (FR-061), group assignment (FR-075), group submitter
  update, group membership adjustment, topic submitted (FR-064), topic
  decision and alternative response (F-75), supervisor assignment (FR-083)
  and reassignment (FR-085). Email bodies carry summary context and a deep
  link only — no topic title, feedback or other confidential content
  (FR-248); email-only, no in-app rows (approved decision 13).
- Shared contracts: Zod schemas for the cohort/arrangement/project-type/
  supervision enums and the Slice 4 DTOs (interfaces already existed in
  `shared/src/enums/contracts.ts`; no Zod did), mirroring the reference
  DTOs with the approved deviations recorded (exactly one designated
  submitter, decision 6; one active topic proposal, decision 9).
- Capacity-gate extraction (FR-039): the F-13 single-create and bulk-import
  capacity reads and the per-institution lifecycle advisory lock move into
  one shared helper before F-19 cohort registration becomes their third
  copy. No behaviour change: same lock key, same ACTIVE+INVITED counting,
  same limit arithmetic, same error messages; existing F-13/F-14/F-15
  tests must stay green untouched.
- Error-code pinning for Slice 4: the two 409 state codes above.
  Duplicate registration/allocation/group-code conflicts stay
  `VALIDATION_ERROR` field errors, matching the F-13/F-15 duplicate
  precedent — pinned here so Steps 1–3 do not invent codes.
- No schema or migration changes (plan verdict: every Slice 4 table
  already exists with RLS and the key uniques/triggers).

## Capabilities

### New Capabilities

- `coordinator-module`: Slice 4 enabler — coordinator scope loading,
  closed-session write guard, route confidentiality classification,
  per-project authorization, Slice 4 audit/outbox registration, shared
  DTO schemas, capacity-gate extraction.

### Modified Capabilities

- None. F-13/F-14/F-15 behaviour is unchanged by the extraction; the
  access-control index already records fail-closed classification
  (FR-230), which this step extends to the new prefixes.

## Non-goals

- Every Slice 4 business endpoint (Steps 1–6): cohort registration,
  bulk cohort CSV, allocation/groups/submitter, topic proposals/review,
  supervisor assignment, reassignment. Step 0 registers their audit codes,
  outbox events and DTO schemas only.
- F-17 oversight, F-26 workload limits (OD-04), FR-053 permitted
  supervision programmes, in-app notifications (F-72) — deferred per the
  approved defaults.
- Client UI, payments, real email transport, archive-export worker,
  recovery-assist rate limiting, user reactivation (recorded follow-ups).
- Database schema/migration changes — none needed.

## Decisions where the baseline is silent

- User-approved Slice 4 defaults (all 15) govern the steps this enabler
  serves; the load-bearing ones here: UPCOMING+ACTIVE writes with CLOSED
  read-only (decision 5), exactly one designated submitter (decision 6),
  one active topic proposal (decision 9), email-only notifications
  (decision 13), no IA project/cohort surface (decision 14).
- Coordinator/supervisor/student/examiner prefixes are confidential as a
  whole rather than per-route: cohort rosters carry student PII and topic
  monitoring carries academic content, and FR-057 limits IA visibility to
  F-09–F-16 metadata. Per-route exceptions can be carved out later only
  with an explicit non-confidential classification and a pinning test.
- Closed-session and archived-programme write denials are 409 state
  conflicts with dedicated codes, distinct from F-15's field-validation
  errors for body-referenced archived/CLOSED records: here the client
  supplied no such reference — the session-bound scope itself is not
  writable.
- Supervisor project access keys on the ACTIVE `project_supervision_history`
  row, not the denormalized `projects.current_supervisor_user_id`, so
  reassignment (Step 6) revokes the former supervisor the moment history
  flips, even if the denormalized column were ever out of sync.
