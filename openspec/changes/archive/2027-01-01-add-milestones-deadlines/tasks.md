# Tasks — add-milestones-deadlines

## 1. Milestone configuration (F-29/F-30)
- [x] 1.1 Boundary schemas: create/patch/delete/order/guidelines, strict scope rejection, offset-required deadlines
- [x] 1.2 Service: append sequence, final-last + uniqueness, title uniqueness, deadline chronology + session bounds in institution timezone
- [x] 1.3 Edit guards: delete only unreferenced, reorder blocked after submissions/unlock, type change blocked after submissions, no-op writes nothing
- [x] 1.4 Programme guidelines publish/clear (programme-level column, decision 8)

## 2. State materialisation and propagation
- [x] 2.1 Milestone-state helper: gating derivation (FR-090), overdue derivation, materialise per project / per scope
- [x] 2.2 Hooks: allocation (individual + group) materialises; topic approval materialises + unlocks Milestone 1
- [x] 2.3 Deadline propagation skipping approved-extension states + overdue re-evaluation (FR-096/FR-097)
- [x] 2.4 Audit (previous/resulting values, FR-280) + deadline notifications via outbox (FR-097)

## 3. Tests and verification
- [x] 3.1 Schema unit tests
- [x] 3.2 Integration (PG16 harness): AC-F29-01/03, AC-F30-01/02, gating/unlock, propagation vs extension, delete/reorder, closed/archived/revoked/cross-scope
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke on built dist
- [x] 3.5 Archive openspec change after verification
