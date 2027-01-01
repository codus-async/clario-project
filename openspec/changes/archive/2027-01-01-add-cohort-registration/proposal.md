## Why

Slice 4 Step 0 landed the coordinator-module enabler (scope loader,
closed-session write guard, PEP confidentiality, per-project
authorization, audit/outbox registration, capacity extraction) with no
business endpoints. This is Slice 4 Step 1 from the approved Slice 4
plan: F-19 cohort registration, the authoritative roster every later
step (bulk CSV, allocation/groups, topics, supervisor assignment)
builds on. All 15 Slice 4 defaults were approved by the user on
2027-01-01; the load-bearing ones here are UPCOMING+ACTIVE writes with
CLOSED read-only (decision 5), PATCH/remove endpoints REST does not
specify (decision 4), email-only notifications (decision 13), no IA
cohort surface (decision 14), and INVITED students registrable while
DEACTIVATED are not (decision 15).

## What Changes

- `GET /api/v1/coordinator/students` (FR-062): the appointment scope's
  cohort roster — search by name/email/matriculation, filter by
  participation status, allocation type and topic status,
  matriculation-ordered cursor pagination consistent with the F-13
  users directory. Group code, designated-submitter flag and assigned
  supervisor name are derived (ACTIVE group membership / ACTIVE
  supervision history) and stay null/false until Steps 3/5 populate
  them; no topic content serialises (BR-25). Reads stay open in CLOSED
  sessions and archived programmes.
- `POST /api/v1/coordinator/students` (FR-059–FR-061), two mutually
  exclusive strict shapes:
  - Existing student: select a STUDENT user of the institution.
    INVITED allowed, DEACTIVATED rejected (decision 15); consumes no
    capacity; the matriculation number is the user's institutional ID
    (not accepted again, so the two stored copies cannot disagree at
    registration); a student with no institutional ID recorded is
    rejected until the IA sets it (F-13).
  - New student: full name, email, matriculation number, under-18
    indicator (+ optional guardian fields, record-only OD-22). Creates
    the INVITED user in the same transaction reusing F-13 machinery:
    STUDENT role only, primary department = the programme's
    department, matriculation = institutional ID, capacity gate
    (ACTIVE+INVITED, FR-039), global email uniqueness, invitation
    outbox event, user-created audit.
  - Duplicate student or matriculation number in the same
    (Programme, Session) rejected as `VALIDATION_ERROR` field errors
    (FR-060, AC-F19-02; Step 0 duplicate-code precedent, DB uniques as
    backstop); the same student in a different programme/session is
    allowed (OD-03). Status initialised
    `REGISTERED_AWAITING_TOPIC`; cohort notification via outbox
    (FR-061, email-only); registration audited in-transaction (BR-28)
    with IDs/status only. F-28 workspace is Slice 5 — registration
    records the entitlement only.
- `PATCH /api/v1/coordinator/students/{registration_id}` (FR-062 record
  correction; REST specifies no endpoint — documented deviation,
  decision 4): matriculation-number correction only, keeping the
  user's institutional ID in sync atomically; identical/case-only
  values are a no-op with no audit record. Identity fields belong to
  the IA's F-13 surface; cohort status/arrangement are system-managed.
- `POST /api/v1/coordinator/students/{registration_id}/remove`
  (FR-062; documented REST deviation, decision 4): hard-deletes an
  unallocated, never-submitted registration only (no project/group,
  arrangement UNASSIGNED, still awaiting topic/allocation, no group
  membership; no WITHDRAWN enum exists). The user account and audit
  history are untouched; re-registering afterwards is allowed.
- Scope discipline throughout (BR-03, AC-F19-03): tenant and
  (Programme, Session) come from the session-bound appointment
  re-loaded in-transaction; programme/session/tenant in path or body
  are rejected by strict schemas; another scope's registration reads
  as 404. Writes pass the Step 0 guard (CLOSED →
  `409 CLOSED_ACADEMIC_SESSION_READ_ONLY`, archived programme →
  `409 PROGRAMME_ARCHIVED`); the whole `/coordinator` prefix is already
  PEP-confidential, so IA/PA contexts are denied before any handler
  (F-18, decision 14).
- Race-safety: every write runs under the shared per-institution
  lifecycle advisory lock (capacity + duplicate checks cannot race a
  concurrent F-13 create or cohort registration), plus the F-13
  per-email lock on the new-student path.
- No schema or migration changes (plan verdict); no new audit codes or
  outbox event types (registered in Step 0 ahead of this producer).

## Capabilities

### New Capabilities

- `cohort-registration`: F-19 cohort roster, single registration
  (existing + new student), matriculation correction, and
  unallocated-registration removal within the coordinator's appointed
  (Programme, Session) scope.

### Modified Capabilities

- None. F-13 behaviour is unchanged; the capacity gate and invitation
  machinery are reused, not modified.

## Non-goals

- Bulk cohort CSV import (Step 2), allocation/groups/submitter
  (Step 3), topic proposals/review (Step 4), supervisor
  assignment/reassignment (Steps 5–6).
- F-28 student workspace payload, in-app notifications (F-72), F-17
  oversight, F-26 workload limits, FR-053 permitted programmes —
  deferred per the approved defaults.
- Client UI, payments, real email transport (recorded follow-ups).
- Database schema/migration changes — none needed.

## Decisions where the baseline is silent

- Existing-student registration takes only `student_user_id`; the
  matriculation number is derived from the user's institutional ID so
  the two stored copies (plan risk: matriculation lives on both
  `users` and the registration) can never disagree at registration,
  and PATCH moves both copies atomically.
- PATCH corrects the matriculation number only. Name/email/department/
  guardian corrections stay on the IA's F-13 surface (email change
  there reissues invitations); the coordinator owns the registration
  record, not the identity record.
- Removal is `POST .../remove`, not DELETE (no DELETE route exists in
  the API; revoke/deactivate precedent), returns the removed record,
  and is a hard delete of the registration only.
- Roster order is matriculation number ascending (the roster's natural
  key) with the registration id as tiebreak/cursor, rather than the
  F-13 directory's full-name order.
- New-student creation appends both the F-13 `INSTITUTIONAL_USER_CREATED`
  audit (actor: the coordinator) and `COHORT_REGISTRATION_CREATED`, so
  user provenance and cohort provenance are each traceable.
