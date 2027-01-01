# Tasks — add-document-storage-enabler

## 1. Contracts and registration
- [x] 1.1 Shared Zod: Slice 5 enum/DTO schemas (document category, malware status, milestone, version, discussion, extension, penalty) + due-soon/reminder constants
- [x] 1.2 Audit codes for Slice 5 (document, milestone, submission, discussion, shared doc, extension, penalty) + DENIED outcome on scoped audit helper
- [x] 1.3 Outbox event types + email templates for all Slice 5 notifications (summary + deep link only, FR-248)
- [x] 1.4 Error codes pinned: file-security (extension/magic/malicious/not-available) + milestone/submission/extension state conflicts

## 2. Storage enabler
- [x] 2.1 Storage adapter port + local-FS driver (key containment) + S3-compatible SigV4 driver (SSE, payload-hash signing, no presigned URLs)
- [x] 2.2 Upload validation: 50 MB streamed cap, extension allow-list, magic bytes incl. ZIP parts, SHA-256, filename sanitisation
- [x] 2.3 Malware scanner port: clamd INSTREAM fail-closed, dev-only bypass rejected in production (env)
- [x] 2.4 Document service: relationship authorization by category, idempotent store, explicit PENDING_SCAN→CLEAN, prepare/record split, authorised download + FR-268 denied audits
- [x] 2.5 PEP classification for every Slice 5 prefix; download route mounted; AGENTS.md note
- [x] 2.6 Schema deviation: migration relaxing malware_scan_status CHECK + schema.sql sync (counts unchanged)

## 3. Tests and verification
- [x] 3.1 Unit: validation/magic/sanitisation, local driver, clamd protocol, S3 signing, contracts, templates, env fail-closed, PEP pins
- [x] 3.2 Integration (PG16 harness): store/idempotency/fail-closed/infected/BR-08 authority, download allow/deny matrix incl. coordinator evidence exception and pending/infected
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke on built dist: download round-trip, IA PEP denial, unauthenticated 401
- [x] 3.5 Archive openspec change after verification
