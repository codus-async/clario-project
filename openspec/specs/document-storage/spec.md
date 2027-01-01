# Document Storage Specification

## Purpose

Behavioral index for the Slice 5 Step 0 storage enabler (F-76–F-78):
the storage adapter, upload validation/malware-scan pipeline,
idempotent document recording, authorised download, and the
classification/audit/outbox/contract registration Steps 1–8 build on.
Normative requirements live in `/docs`; this file records only what
shipped and points back by ID.

## Requirements

### Requirement: [FR-262] Documents live in object storage behind an adapter
The system SHALL store document bytes in S3-compatible object storage
in production and a local-filesystem driver in dev/test, behind one
adapter interface, with opaque institution/project-partitioned keys
that never contain user filenames; file bytes SHALL never be stored
in PostgreSQL, and production config SHALL refuse the local driver.

#### Scenario: Production without object storage fails startup
- **WHEN** the process starts in production with the local driver
- **THEN** configuration validation rejects it before serving traffic

_Source: `docs/consolidated_functional_requirements.md` FR-262 · code: `backend/src/infrastructure/storage/`, `backend/src/config/env.ts`_

### Requirement: [FR-263] Uploads are validated and malware-scanned fail-closed
Every upload SHALL pass extension allow-list, magic-byte inspection
(including ZIP container parts for docx/pptx), SHA-256 and the 50 MB
streamed cap, and SHALL be malware-scanned before recording; scanner
failure SHALL reject the upload, infected files SHALL store no row,
and `storage_objects` SHALL be written `PENDING_SCAN` explicitly and
promoted to `CLEAN` only on a scan verdict.

#### Scenario: Renamed executable rejected (AC-F32-02)
- **WHEN** an executable renamed to `.pdf` is uploaded
- **THEN** magic-byte inspection rejects it and nothing is stored

_Source: `docs/consolidated_functional_requirements.md` FR-103, FR-263 · AC-F32-02 · code: `backend/src/infrastructure/storage/file-validation.ts`, `malware-scanner.ts`_

### Requirement: [FR-265] Idempotent upload retry never duplicates
A retry with the same idempotency token and identical content SHALL
return the original storage object; the same token with different
content, project, uploader or category SHALL be a validation
conflict, never a silent alias.

#### Scenario: Interrupted upload retried (DAT-05)
- **WHEN** a client retries an upload with its original token
- **THEN** exactly one storage object exists and it is returned

_Source: `docs/consolidated_functional_requirements.md` FR-265 · DAT-03, DAT-05 · code: `backend/src/modules/workspace/document.service.ts`_

### Requirement: [FR-266] Download is relationship-authorized on every request
Document download SHALL require a per-project relationship (owner,
group member, designated submitter, assigned supervisor via ACTIVE
history), SHALL deny coordinators document content except extension
evidence (metadata-only monitoring), SHALL deny IA/PA and former
supervisors, SHALL never serve `PENDING_SCAN`/`REJECTED_INFECTED`
objects, and SHALL audit denied attempts.

#### Scenario: Coordinator requests a submission document (BR-26)
- **WHEN** a coordinator-of-scope downloads a milestone submission
- **THEN** the request is denied 403 and a DENIED audit row is written

_Source: `docs/consolidated_functional_requirements.md` FR-266–FR-268 · BR-25, BR-26, SEC-11, SEC-12 · code: `backend/src/modules/workspace/document.service.ts`, `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-056] Slice 5 surfaces are confidential to admins
The system SHALL classify workspace, uploads, extensions,
shared-documents, document download, supervisor dashboard and
coordinator milestone/progress/extension/penalty prefixes as
confidential, denying Institutional/Platform Admin contexts by full
assigned-role set with `403 CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED`.

#### Scenario: IA requests a document download (AC-F18-01)
- **WHEN** an Institutional Admin directly requests the download route
- **THEN** the PEP rejects it 403 before any handler runs

_Source: `docs/consolidated_functional_requirements.md` FR-056–FR-058 · AC-F18-01/02, BR-25 · code: `backend/src/modules/access-control/pep.policy.ts`_
