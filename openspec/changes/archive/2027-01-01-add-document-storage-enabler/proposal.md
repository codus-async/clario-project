## Why

Slice 4 (F-19–F-27) is complete: a project can be registered,
allocated, topic-approved and supervised, but there is nowhere for
supervision documents to live. Slice 5 (F-28–F-44 + F-76–F-80, all 20
plan defaults approved 2027-01-01) is where supervision happens, and
documents are the most sensitive academic content yet. This is Step 0,
the storage enabler: adapter, upload validation/scan pipeline,
authorised download, PEP classification, and audit/outbox/contract
registration every later step builds on. No business endpoints beyond
the download route that proves the pipeline.

## What Changes

- New `backend/src/infrastructure/storage/`: storage adapter port with
  local-filesystem (dev/test) and S3-compatible SigV4 (production)
  drivers — no DB blobs, no presigned URLs (decisions 3–5);
  single-shot streamed multipart boundary (50 MB cap while streaming
  to temp disk, decision 4); validation pipeline (extension
  allow-list, magic-byte inspection incl. ZIP parts for docx/pptx,
  SHA-256, filename sanitisation); malware scanner port (ClamAV
  `clamd` INSTREAM, fail closed; explicit dev-only bypass rejected in
  production, as is the local driver).
- New `backend/src/modules/workspace/` document service: relationship
  authorization by category (BR-08 formal submitter, members for
  shared/evidence, assigned supervisor for feedback attachments),
  idempotency-token retry returning the original object (DAT-05),
  `storage_objects` written `PENDING_SCAN` explicitly and promoted to
  `CLEAN` only on a scan verdict, in-transaction audit (IDs/status
  only, never filenames). Prepare/record split lets Step 3 record the
  object inside the submission transaction.
- `GET /api/v1/documents/{id}/download` (F-77): PEP-confidential,
  relationship-authorized per request, coordinator metadata-only
  except extension evidence (decision 6), former supervisor revoked,
  non-CLEAN never downloadable, denied attempts audited (FR-268),
  streamed with attachment/nosniff/no-store headers.
- PEP classification pinned for every Slice 5 prefix (workspace,
  uploads, extensions, shared-documents, documents/download,
  supervisor dashboard, coordinator milestones/progress/extensions/
  late-penalty surfaces) — IA/PA denied throughout (BR-25).
- Slice 5 audit codes, outbox event types + email templates, shared
  DTO/enum schemas (due-soon 72h decision 9, reminders 7d/3d/24h
  decision 18), and file-security/state error codes registered ahead
  of producers.
- **Deviation from the plan's zero-schema verdict:** the init schema
  constrained `malware_scan_status = 'CLEAN'` only, making the
  explicit `PENDING_SCAN` write impossible. Migration
  `20270101160000_storage_malware_scan_status` relaxes the CHECK to
  the enum's three values and `docs/clario_mvp_schema.sql` is synced;
  table/index/trigger counts unchanged (44/90/7).

## Impact

- Affected specs: document-storage (new), access-control
  (classification pins).
- Production dependencies introduced: S3-compatible bucket +
  credentials (user decision, OD-15) and a reachable ClamAV daemon;
  development proceeds against local driver + bypass.
- No client changes; no existing endpoint behaviour changes.
