# Tasks — add-bulk-user-import

## 1. Contracts and upload boundary
- [x] 1.1 Shared DTOs: bulk-import report/row-error/capacity, CSV contract constants (FR-038)
- [x] 1.2 Multipart upload middleware: multer memory storage, 2 MiB cap, single `file` part, no form fields
- [x] 1.3 File checks: `.csv` extension, content-type allowlist, strict UTF-8, NUL rejection
- [x] 1.4 `INSTITUTIONAL_USERS_BULK_IMPORTED` audit code (F-82, BR-28); PEP classification pinned for `/users/bulk-import`

## 2. Service and HTTP
- [x] 2.1 CSV decoding: strict headers (programme column rejected), BOM/CRLF/quoted fields, physical line numbers, 1,000-row cap
- [x] 2.2 Whole-file validation: row shape, in-file duplicates, guardian consistency, department codes, existing email/ID, batch capacity under lifecycle + sorted email locks
- [x] 2.3 Dry-run preview (`?dry_run=true`) writes nothing; atomic import creates users/roles/invitations + one batch audit in one transaction
- [x] 2.4 Controller/route: IA gate, 200 preview / 201 import / 400 RFC 9457 + `import_report` extension

## 3. Tests and verification
- [x] 3.1 Unit: CSV decoder, query schema, upload boundary (oversized/extra parts/content checks), controller IA gate + status mapping, PEP classification
- [x] 3.2 Integration (testcontainers): dry-run creates nothing, atomic import, one bad row imports nothing, duplicates/existing/archived/mixed-roles/guardian report, batch capacity, bulk-vs-single-create concurrency, cross-tenant denial
- [x] 3.3 CI order: shared build, typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke on built dist: multipart dry-run → import → invited user activates; archive change
