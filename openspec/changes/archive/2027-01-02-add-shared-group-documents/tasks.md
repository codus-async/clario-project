# Tasks — add-shared-group-documents

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: shared document/revision, create/revise/patch/promote requests
- [x] 1.2 Strict body/params/query schemas (title 3–150, scope smuggling rejected)
- [x] 1.3 `SHARED_DOCUMENT_STATE_CONFLICT` error code (409)

## 2. Shared document service
- [x] 2.1 Group resolution by relationship; member write, supervisor read, coordinator metadata-only
- [x] 2.2 Create/revise via Step 0 pipeline with idempotency replay/conflict, revision history
- [x] 2.3 Metadata patch (no-op writes nothing), archive (idempotent, decision 13)
- [x] 2.4 Promotion: BR-08 submitter-only, bytes copied to new immutable formal object (BR-11)
- [x] 2.5 Audit + member outbox notifications (IDs/status only)

## 3. Wiring
- [x] 3.1 Controller handlers, `/api/v1/groups` routes under PEP-confidential prefix, app mounting

## 4. Tests and verification
- [x] 4.1 Schema unit tests
- [x] 4.2 Integration: AC-F37-01…03, denial matrix, archive, promotion survives archive, closed-session
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist
- [x] 4.5 Archive openspec change after verification
