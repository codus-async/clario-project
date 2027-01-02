# Shared Group Documents Specification

## Purpose

Behavioral index for Slice 5 Step 5 (F-37): shared working
documents, revision history, archiving and promotion to formal
submission. Normative requirements live in `/docs`; this file records
only what shipped and points back by ID.

## Requirements

### Requirement: [FR-122] Any active member uploads and revises
The system SHALL allow any active group member to upload a shared
working document and upload new revisions under
`/groups/{group_id}/shared-documents`, without submitter gating and
without creating a formal submission (BR-08); the assigned supervisor
SHALL read/download only, the coordinator SHALL see metadata only,
and cross-group, former-supervisor and IA/PA callers SHALL be denied.

#### Scenario: Non-submitter member uploads and revises (AC-F37-01)
- **WHEN** a non-designated member uploads a draft and later revises it
- **THEN** both revisions are preserved with uploader and timestamp, visible to the group and supervisor, and no formal version exists

_Source: `docs/consolidated_functional_requirements.md` FR-122, FR-125 · code: `backend/src/modules/workspace/shared-document.service.ts`_

### Requirement: [FR-123] File security on shared uploads
The system SHALL enforce the Step 0 pipeline on shared uploads:
50 MB cap, PDF/DOC/DOCX/PPT/PPTX allow-list, magic-byte validation
and malware scan, with idempotency-token replay/conflict semantics.

#### Scenario: Disguised or unsupported file rejected (AC-F37-03)
- **WHEN** a member uploads a `.zip` or a renamed executable as `.pdf`
- **THEN** the upload is rejected and nothing is stored

_Source: `docs/consolidated_functional_requirements.md` FR-123 · code: `backend/src/modules/workspace/shared-document.service.ts`_

### Requirement: [FR-124] Editing means revision, metadata or archive
The system SHALL treat editing as a new revision, a title /
target-milestone-tag update, or archiving — not real-time
co-authoring. Archiving SHALL hide the document from the active list
while revisions remain member-downloadable, with no hard delete;
archived documents SHALL NOT be revised or promoted.

_Source: `docs/consolidated_functional_requirements.md` FR-124 · code: `backend/src/modules/workspace/shared-document.service.ts`_

### Requirement: [FR-126] Designated submitter promotes to formal
The system SHALL allow only the designated submitter to promote a
shared document revision into a formal milestone submission, copying
the bytes into a new immutable formal storage object (never aliasing,
BR-11) with provenance recorded, so the formal version survives
shared-document archiving.

#### Scenario: Promotion records a formal version (AC-F37-02)
- **WHEN** the designated submitter promotes revision 2 for an unlocked milestone
- **THEN** formal Version 1 is recorded awaiting supervisor review, backed by a different immutable object, and remains downloadable after the shared document is archived

_Source: `docs/consolidated_functional_requirements.md` FR-126 · code: `backend/src/modules/workspace/shared-document.service.ts`_
