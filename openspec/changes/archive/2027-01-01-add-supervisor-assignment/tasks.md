# Tasks — add-supervisor-assignment

## 1. Contracts and boundary
- [x] 1.1 Shared DTOs: selector item/list, assignment/result, eligibility flag on roster/group/monitoring, 1,000-ID bulk cap in `coordinator-projects.ts`
- [x] 1.2 Wire schemas (strict, scope fields rejected): selector query (search/department/cursor/limit), assign body (duplicate project IDs rejected)
- [x] 1.3 PEP: `/coordinator/supervisors` + `/coordinator/projects/assign-supervisor` covered by the confidential coordinator prefix (Step 0); IA denial verified in smoke

## 2. Supervisor assignment service (F-24 + F-25-lite)
- [x] 2.1 Selector: AVAILABLE + ACTIVE + role-holding only (AC-F16-02), institution-wide, derived workload counts, search/department filter, pagination, no email/ID serialisation
- [x] 2.2 Assign: scope/lifecycle/no-existing-assignment gates, BR-05 current-submitted-proposal gate, supervisor eligibility/account/role gates, all validated before any write (bulk all-or-nothing under lifecycle lock)
- [x] 2.3 Effects: ACTIVE history row, current-supervisor sync, proposal → UNDER_SUPERVISOR_REVIEW, audit IDs/status only, supervisor + student outbox notifications
- [x] 2.4 FR-055 eligibility flag on roster/group/monitoring; wiring (controller + routes + dependencies); AGENTS.md note

## 3. Tests and verification
- [x] 3.1 Unit: boundary schemas (duplicates, empty batch, scope smuggling, selector query)
- [x] 3.2 Integration (testcontainers): AC-F24-01/02, AC-F16-02, no/rejected-topic BR-05, bulk atomic rollback, concurrent assignment race, cross-scope/cross-tenant, closed/archived/revoked denial, workload counts, FR-055 flag, assign→approve end-to-end
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness (838 baseline)
- [x] 3.4 HTTP smoke on built dist: selector, assign, duplicate/already-assigned refusal, IA PEP denial, closed-session 409, unauthenticated 401
- [x] 3.5 Archive openspec change after verification
