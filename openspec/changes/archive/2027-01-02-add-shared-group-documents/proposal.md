## Why

Slice 5 Steps 3–4 made formal submission and review possible, but
non-submitter group members still have nowhere to contribute files.
Step 5 (F-37) adds the shared working-document repository: any active
member uploads/revises/archives, the supervisor reads, and the
designated submitter promotes a vetted revision into a formal
submission. All 20 Slice 5 defaults approved 2027-01-01 (coordinator
metadata-only decision 6, archive decision 13, ACTIVE-session writes
decision 20).

## What Changes

- `GET|POST /api/v1/groups/{group_id}/shared-documents`,
  `GET|PATCH /api/v1/groups/{group_id}/shared-documents/{document_id}`,
  `POST .../{document_id}/revisions|archive|promote` — PEP-confidential
  prefix (IA/PA denied), relationship-resolved per request.
- Any active group member uploads/revises/archives/patches metadata
  (FR-122/FR-124, explicitly not submitter-gated, AC-F37-01);
  assigned supervisor read/download only; coordinator metadata-only
  (title/filename/notes/download path null, decision 6); cross-group
  and former-supervisor denied.
- Step 0 pipeline (50 MB, formats, magic bytes, scan, AC-F37-03),
  category `SHARED_GROUP_WORKING_DOC`, not immutable-formal;
  mandatory Idempotency-Key with replay/conflict semantics (DAT-05).
  Revision history preserved with uploader + timestamp (FR-125).
- Archive hides from the active list, revisions remain
  member-downloadable, no hard delete (decision 13); archived
  documents cannot be revised or promoted
  (`SHARED_DOCUMENT_STATE_CONFLICT` 409).
- Promotion (FR-126, AC-F37-02) is designated-submitter-only (BR-08):
  the chosen revision's bytes are copied through the Step 3
  submission flow into a new immutable formal object — never aliased
  (BR-11) — with provenance IDs in submission notes/audit.
- Audit `SHARED_DOCUMENT_CREATED/REVISED/ARCHIVED` (IDs/status only);
  other members notified on upload/revision via the new
  `SHARED_DOCUMENT_NOTIFICATION` outbox event (summary + deep link).
- No schema changes. The schema has no description column, so
  metadata editing is title + target-milestone tag (FR-124).

## Impact

- New: `shared-document.service/schemas/types`, group routes,
  shared DTOs, error code, outbox event/template, tests.
- Modified: workspace controller/dependencies/routes, app mounting,
  submission provenance in audit, AGENTS.md note.
