# Tasks — add-allocation-groups

## 1. Contracts and boundary
- [x] 1.1 Shared DTOs: individual allocation, project group + member roster, membership add/remove/transfer (justification 10–500) in `coordinator-projects.ts`
- [x] 1.2 Wire schemas (strict, scope fields rejected): allocate individual, group list query, create group (≥2 members, exactly one member submitter, no duplicates), submitter PUT (empty set rejected), membership add/remove/transfer
- [x] 1.3 PEP: `/projects/{id}/group` classified confidential (FR-076 roster PII, IA/PA denied); classification pinned in tests

## 2. Allocation/group service (F-21–F-23)
- [x] 2.1 Individual allocation: INDIVIDUAL shell + registration ALLOCATED under lifecycle lock, FR-071 double-allocation validation error, DEACTIVATED rejected / INVITED allowed, audit only (no spec'd notification event)
- [x] 2.2 Group creation/list/get: case-insensitive unique code, ≥2 unallocated in-scope members, exactly one submitter, member notifications + audit, group-code-ordered cursor pagination + search, derived topic status / assigned supervisor
- [x] 2.3 Submitter transfer: ACTIVE-member target, empty set rejected (AC-F23-03), same-submitter no-op, previous+new notifications, audit
- [x] 2.4 Membership add/remove/transfer pre-topic-approval (OD-01): mandatory justification in audit, ≥2 retained, submitter replacement rule, removed student back to UNASSIGNED, archived member row reactivates on re-add, transfer dual audit
- [x] 2.5 Project roster by relationship (member/assigned supervisor/coordinator; IA denied); wiring (controller + routes + dependencies); AGENTS.md note

## 3. Tests and verification
- [x] 3.1 Unit: boundary schemas (min size, exactly-one submitter, duplicates, scope smuggling, justification bounds, empty submitter set)
- [x] 3.2 Integration (testcontainers): AC-F21-01/02, AC-F22-01/02, AC-F23-03, roster visibility/denial, duplicate code, cross-scope 404, closed/archived/revoked denial, membership adjustment + approved-topic block, concurrency races (double allocation, duplicate code), programme archive guard on real projects
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness (808 baseline + 17 new = 825, all green)
- [x] 3.4 HTTP smoke on built dist: individual/group allocation, duplicate refusal, submitter transfer, membership adjustment, closed-session denial, IA PEP denial, cross-scope 404
- [x] 3.5 Archive openspec change after verification
