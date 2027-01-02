# Tasks — add-review-feedback-discussions

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: review decision/request/result, discussion entry/attachment
- [x] 1.2 Strict body/params/query schemas (mandatory feedback, scope smuggling rejected)
- [x] 1.3 `SUBMISSION_REVIEW_STATE_CONFLICT` error code (409, FR-109)

## 2. Review/discussion service
- [x] 2.1 Assigned-supervisor-only review, latest-awaiting gate, ACTIVE session, results unpublished
- [x] 2.2 Approval unlock chain + examination-document derivation; revisions/rejection re-open + overdue
- [x] 2.3 Formal feedback entry + annotated attachment via Step 0 pipeline
- [x] 2.4 Version-bound discussions: member/supervisor post+read, coordinator/IA denial, append-only
- [x] 2.5 Audit + counterpart outbox notifications (IDs/status/decision only)

## 3. Wiring
- [x] 3.1 Controller handlers (JSON/multipart optional file), routes under PEP-confidential submissions prefix

## 4. Tests and verification
- [x] 4.1 Schema unit tests
- [x] 4.2 Integration: AC-F33-01…03, AC-F34-01/02, unlock chain, former-supervisor/coordinator/IA denial, attachment, final, closed-session
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist
- [x] 4.5 Archive openspec change after verification
