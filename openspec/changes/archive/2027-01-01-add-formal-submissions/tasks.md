# Tasks — add-formal-submissions

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: submittable states, formal submission version, late-penalty consequence
- [x] 1.2 Strict multipart body schema (notes/revision summary, scope smuggling rejected), params + history query schemas
- [x] 1.3 `MILESTONE_ALREADY_APPROVED` error code (409, FR-106)

## 2. Submission service
- [x] 2.1 Preflight gates: BR-08, milestone scope, state, BR-10 topic/preceding approval, ACTIVE session, results unpublished
- [x] 2.2 Step 0 prepare (per-milestone extensions, scan) → record in submission transaction under lifecycle lock
- [x] 2.3 Version numbering/parent linkage, state transition, overdue clear, final lifecycle transition
- [x] 2.4 Deadline-exact late recording from server receipt (FR-146, decision 16)
- [x] 2.5 Idempotent replay (same token+bytes returns original; different bytes conflict), concurrent exactly-one
- [x] 2.6 Audit + supervisor outbox notification (IDs/status/summary only)
- [x] 2.7 Late-penalty hook in-transaction (FR-149 ordering; Step 7 fills it)
- [x] 2.8 Version history read with coordinator metadata-only redaction

## 3. Wiring
- [x] 3.1 Controller handlers (multipart, Idempotency-Key, temp cleanup), submissions router + app mount

## 4. Tests and verification
- [x] 4.1 Schema unit + lateness maths tests
- [x] 4.2 Integration: AC-F32-01…03, AC-F35-01/02, AC-F43-01, BR-08/BR-10 denial, race, closed-session, coordinator redaction, former-supervisor/IA denial
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist (real upload + download round-trip)
- [x] 4.5 Archive openspec change after verification
