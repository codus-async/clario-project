# Tasks — add-topic-proposals

## 1. Contracts and boundary
- [x] 1.1 Shared DTOs: alternative-response ACCEPT revised-proposal fields, `duplicateTitleWarning`, coordinator monitoring item/list in `coordinator-projects.ts`
- [x] 1.2 Wire schemas (strict, scope fields rejected): submit proposal (FR-063 lengths), history query, supervisor decision (feedback/alternative required per decision), alternative response, coordinator monitoring query (FR-069 status vocabulary incl. `NO_TOPIC_PROPOSED`)
- [x] 1.3 PEP: `/projects/{id}/topic-proposals` + decision/alternative subpaths and `/coordinator/topic-proposals` already classified confidential (Step 0); classification pinned in tests

## 2. Topic proposal service (F-20)
- [x] 2.1 Submit: owner/designated-submitter only (BR-08 denial for non-designated members), one active proposal under lifecycle lock, revision parent linkage, duplicate-title warning, status by supervisor assignment, coordinator/supervisor outbox notification, audit IDs/status only
- [x] 2.2 History: owner/members/assigned supervisor/coordinator-of-scope by relationship; IA/PA and unrelated actors denied; cursor pagination
- [x] 2.3 Decision: assigned supervisor only (BR-26 coordinator read-only); APPROVE locks title + supersedes pending + lifecycle; REJECT mandatory feedback; SUGGEST_ALTERNATIVE mandatory alternative fields; student/group notification + audit
- [x] 2.4 Alternative response (OD-02): ACCEPT creates revised iteration for final sign-off (no auto-approval), DECLINE rejects awaiting revision; supervisor notification + audit
- [x] 2.5 Coordinator monitoring: scope projects with derived topic status, FR-069 filters, search, pagination, no topic content; wiring (controller + routes + dependencies); AGENTS.md note

## 3. Tests and verification
- [x] 3.1 Unit: boundary schemas (lengths, decision-conditional fields, scope smuggling, monitoring vocabulary)
- [x] 3.2 Integration (testcontainers): AC-F20-01…04, BR-08 non-submitter denial, one-active concurrency race, duplicate-title warning, alternative accept/decline, supersede-on-approve, coordinator decision denial (BR-26), unassigned-supervisor denial, cross-scope/closed/archived/revoked denial, membership adjustment blocked after real approval (OD-01)
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness (825 baseline)
- [x] 3.4 HTTP smoke on built dist: submit, non-submitter denial, approve, revision, alternative, IA PEP denial, closed-session 409, unauthenticated 401
- [x] 3.5 Archive openspec change after verification
