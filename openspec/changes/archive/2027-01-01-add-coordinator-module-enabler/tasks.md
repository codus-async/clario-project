# Tasks — add-coordinator-module-enabler

## 1. Contracts and registration
- [x] 1.1 Shared Zod: cohort/arrangement/project-type/supervision enum schemas + Slice 4 DTO schemas (cohort registration, topic proposal/decision/alternative, group create/submitter, assign/reassign supervisor) with approved deviations recorded
- [x] 1.2 Audit codes for Slice 4 (cohort, allocation, group, topic, supervision) + module audit helper (projectId, programme/session, confidential flag, IDs/status only)
- [x] 1.3 Outbox event types + email templates for all Slice 4 notifications (summary + deep link only, FR-248); renderer tests per event
- [x] 1.4 Error codes pinned: `CLOSED_ACADEMIC_SESSION_READ_ONLY`, `PROGRAMME_ARCHIVED` (409); duplicates stay field-validation errors

## 2. Coordinator module enabler
- [x] 2.1 Scope loader: controller role assertion + in-transaction appointment reload (authoritative programme/session, revoked fails closed, BR-03)
- [x] 2.2 Write guard: UPCOMING+ACTIVE writable, CLOSED read-only (AC-F12-03), programme must be ACTIVE
- [x] 2.3 Per-project authorization helper: owner/member/submitter/assigned-supervisor/coordinator-of-scope, cross-tenant 404, BR-08 assertion (SEC-11/SEC-12)
- [x] 2.4 PEP classification: coordinator/supervisor/student/examiner prefixes confidential, topic-proposals subpaths pinned, `/projects` metadata serializer constraint recorded; classification tests
- [x] 2.5 Capacity-gate extraction: shared lifecycle lock + capacity read used by F-13 single/bulk (and F-15 lock), zero behaviour change
- [x] 2.6 Wiring: coordinator + projects routers mounted after PEP, no endpoints yet; AGENTS.md module note

## 3. Tests and verification
- [x] 3.1 Unit: PEP classification pins (IA/PA denial, dual-role, unknown fail-closed), shared DTO/enum schemas, outbox template rendering, capacity exceeded arithmetic
- [x] 3.2 Integration (testcontainers): scope loader (authoritative scope, revoked/missing/cross-tenant denial), write guard (UPCOMING/ACTIVE ok, CLOSED/archived denied), per-project access (owner/member/submitter/supervisor/coordinator allowed; unassigned/former supervisor, out-of-scope coordinator, IA, cross-tenant denied), audit helper row shape, capacity read under lock
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness (736 baseline + new, all green)
- [x] 3.4 HTTP smoke on built dist: coordinator context, IA/PA PEP classification denials on coordinator/topic prefixes, unknown-route 404 wiring health
- [x] 3.5 Archive openspec change after verification
