# Tasks — add-supervisor-reassignment-confidentiality

## 1. Contracts and boundary
- [x] 1.1 Shared reassignment result DTO in `coordinator-projects.ts` (request DTO from Step 0)
- [x] 1.2 Wire schema (strict, scope fields rejected): `supervisor_record_id` + `reason` 10–500
- [x] 1.3 PEP: reassignment route covered by the confidential coordinator prefix; F-18 sweep pins every mounted route

## 2. Reassignment service (F-27)
- [x] 2.1 Gates: scope 404, ACTIVE supervisor required, F-24 supervisor gates, new ≠ current, sitting-examiner block (FR-162), results-published block (decision 12), write guard
- [x] 2.2 Atomic handover under lifecycle lock: former row REASSIGNED_HISTORICAL (ended_at/by/reason), new ACTIVE row, current-supervisor sync, topic/approvals preserved (BR-10), A→B→A
- [x] 2.3 Audit (reason as justification, IDs/status only) + outbox to new/former/students; wiring (controller + route); AGENTS.md note

## 3. F-18 hardening
- [x] 3.1 Classification sweep tests: IA/PA + dual IA+Supervisor denied on confidential surfaces incl. reassignment; admin/metadata reachable
- [x] 3.2 Gap fixes: `/projects` metadata rule depth-capped; deep `platform` segment no longer reclassifies academic routes
- [x] 3.3 Programme archive guard extended to ACTIVE-session cohort registrations (UPCOMING does not block)

## 4. Tests and verification
- [x] 4.1 Unit: boundary schema (reason bounds, scope smuggling), shared DTO, PEP sweep
- [x] 4.2 Integration (embedded PG16 harness): AC-F27-01/02, under-review preservation, group notifications, A→B→A, gates, examiner conflict, results-published, concurrency, closed/archived/revoked, archive guard
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 4.4 HTTP smoke on built dist: reassign happy path, IA PEP denial, unauthenticated 401
- [x] 4.5 Archive openspec change after verification
