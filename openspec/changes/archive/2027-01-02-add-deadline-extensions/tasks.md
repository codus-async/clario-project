# Tasks — add-deadline-extensions

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: extension request + create/recommend/decide requests, bounds constants
- [x] 1.2 Strict body/params/query schemas (offset deadlines, scope smuggling rejected)

## 2. Extension service
- [x] 2.1 Request by owner/any member, evidence via Step 0, one-open rule, AC-F42-03
- [x] 2.2 Supervisor recommendation/decline with mandatory comments (FR-142)
- [x] 2.3 Coordinator queue + decision, AC-F42-02, deadline/overdue/job reschedule (FR-143)
- [x] 2.4 List/read tracking (FR-144), coordinator metadata-only + evidence exception
- [x] 2.5 Audit + outbox notifications (IDs/status/dates only)

## 3. Wiring
- [x] 3.1 Controller handlers, project + coordinator routes under PEP-confidential prefixes, app mounting

## 4. Tests and verification
- [x] 4.1 Schema unit tests
- [x] 4.2 Integration: AC-F42-01…03, decline/reject, evidence access, overdue clearing, closed-session
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist
- [x] 4.5 Archive openspec change after verification
