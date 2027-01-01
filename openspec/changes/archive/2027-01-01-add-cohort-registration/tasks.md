# Tasks — add-cohort-registration

## 1. Contracts and boundary
- [x] 1.1 Wire schemas (strict, snake_case): roster query (search + participation/allocation/topic-status filters + cursor), register body union (existing `student_user_id` XOR new-student record; programme/session/tenant smuggling rejected, AC-F19-03), PATCH matriculation-only, remove empty body, registration-id params
- [x] 1.2 Serializer: snake_case mirror of shared cohort DTO + student account status; derived group code / designated-submitter / assigned-supervisor fields (null/false until Steps 3/5); no topic content (BR-25)

## 2. Cohort service (F-19)
- [x] 2.1 Roster `GET /coordinator/students` (FR-062): scope from re-loaded appointment, search name/email/matriculation, status/arrangement/topic-status filters, matriculation-ordered cursor pagination, reads open in CLOSED sessions
- [x] 2.2 Register existing student (FR-059/FR-061): tenant STUDENT user, INVITED ok / DEACTIVATED rejected, matriculation = institutional ID, no capacity consumed, cohort notification + audit in-transaction
- [x] 2.3 Register new student (FR-059/FR-039): INVITED user + STUDENT role + programme department + capacity gate + global email uniqueness + invitation/cohort outbox + dual audit, all atomic under lifecycle + email locks
- [x] 2.4 Duplicate guards (FR-060): same student or matriculation in (Programme, Session) rejected as field errors, DB uniques as backstop; different programme/session allowed (OD-03)
- [x] 2.5 PATCH matriculation correction with institutional-ID sync (no-op writes no audit); POST remove hard-deletes unallocated/never-submitted registration only, user untouched
- [x] 2.6 Write guard on every mutation (CLOSED/archived 409, AC-F12-03); cross-scope registration 404; revoked/mismatched appointment 403 (BR-03)
- [x] 2.7 Wiring: coordinator controller + routes, payload cipher in module deps, AGENTS.md module note

## 3. Tests and verification
- [x] 3.1 Unit: boundary schemas (both register shapes, mixed-shape and scope-smuggling rejection, filters, PATCH/remove shapes)
- [x] 3.2 Integration (testcontainers): AC-F19-01 existing + new registration (status, notification, audit, invitation), AC-F19-02 duplicates, capacity boundary + existing-path exemption, global email/matriculation duplicates, guardian consistency, INVITED/DEACTIVATED/non-student/cross-tenant selection, closed-session/archived denial with roster readable, cross-scope 404/empty roster, search/filters/topic-status/cursor pagination, PATCH sync + no-op, remove + re-register + allocated refusal
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness (764 baseline + new, all green)
- [x] 3.4 HTTP smoke on built dist: coordinator context register/list/patch/remove valid paths, IA PEP denial on `/coordinator/students`, duplicate + closed-session denials
- [x] 3.5 Archive openspec change after verification
