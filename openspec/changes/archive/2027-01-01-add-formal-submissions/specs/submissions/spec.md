# Formal Submissions Specification

## Purpose

Behavioral index for Slice 5 Step 3 (F-32/F-35/F-43): formal milestone
submissions, immutable version history and late recording. Normative
requirements live in `/docs`; this file records only what shipped and
points back by ID.

## Requirements

### Requirement: [FR-102] Formal submission by owner/designated submitter
The system SHALL accept `POST /projects/{project_id}/milestones/{milestone_id}/submissions`
(multipart file + optional notes) only from the individual owner or the
group's designated submitter for an unlocked milestone; a
non-designated member SHALL receive 409
`BR_08_DESIGNATED_SUBMITTER_ONLY`, and IA/PA SHALL be denied.

#### Scenario: Valid submission (AC-F32-01) and submitter authority
- **WHEN** the designated submitter uploads a valid document before the deadline
- **THEN** Version 1 is stored immutable, state is `SUBMITTED_AWAITING_REVIEW`, on-time, and the supervisor is notified

_Source: `docs/consolidated_functional_requirements.md` FR-102, FR-105 · code: `backend/src/modules/workspace/submission.service.ts`_

### Requirement: [FR-103] File validation before formal recording
The system SHALL run the Step 0 pipeline (50 MB streamed cap,
per-milestone permitted extensions, magic-byte inspection, SHA-256,
malware scan fail-closed) before any formal version exists; a
disguised executable or non-permitted extension SHALL be rejected
with no version recorded.

#### Scenario: Disguised extension (AC-F32-02)
- **WHEN** an executable renamed to `chapter1.pdf` is submitted
- **THEN** the upload is rejected and no formal submission is recorded

_Source: `docs/consolidated_functional_requirements.md` FR-103, FR-104 · code: `backend/src/modules/workspace/submission.service.ts`_

### Requirement: [FR-104] Idempotent submission retry
The system SHALL require an idempotency token and SHALL return the
original version on a retry with the same token and bytes, never
duplicating the version; the same token with different bytes SHALL
conflict. Concurrent submissions for one milestone SHALL yield
exactly one version.

#### Scenario: Interrupted upload retry (AC-F32-03)
- **WHEN** a queued upload retries with the same token after a drop
- **THEN** exactly one formal submission version exists

_Source: `docs/consolidated_functional_requirements.md` FR-104 · code: `backend/src/modules/workspace/submission.service.ts`_

### Requirement: [FR-106] Submission state gating
The system SHALL block formal submission while a milestone is
`SUBMITTED_AWAITING_REVIEW` or `APPROVED`, while locked (topic or
preceding milestone unapproved, BR-10), in a non-ACTIVE session, or
after results publication; resubmission SHALL require a revision
summary (FR-116) and SHALL chain the new version to its parent.

#### Scenario: Resubmission after revisions requested (AC-F35-01)
- **WHEN** Version 1 is returned and the student resubmits with a summary
- **THEN** Version 2 is created, Version 1 is preserved, and state returns to awaiting review

_Source: `docs/consolidated_functional_requirements.md` FR-106, FR-116, FR-117 · code: `backend/src/modules/workspace/submission.service.ts`_

### Requirement: [FR-118] Chronological version history
The system SHALL serve `GET /projects/{project_id}/milestones/{milestone_id}/versions`
chronologically with notes, revision summaries, lateness, review
outcome and download paths to owner/members/assigned supervisor;
coordinators SHALL see metadata only and former supervisors/IA/PA
SHALL be denied. No delete/overwrite route SHALL exist.

#### Scenario: Version history inspection (AC-F35-02, AC-F35-03)
- **WHEN** the supervisor opens version history with v1 and v2 present
- **THEN** both versions inspect/download in order and neither can be deleted

_Source: `docs/consolidated_functional_requirements.md` FR-118 · code: `backend/src/modules/workspace/submission.service.ts`_

### Requirement: [FR-146] Deadline-exact late recording
The system SHALL compare server receipt against the effective
deadline: receipt after deadline records `is_late` with exact late
minutes and days-ceil, displayed with deadline/receipt/penalty
consequence to student, supervisor and coordinator; grace affects
penalty only, never `is_late`. Late submission SHALL be permitted
while the session is ACTIVE and results are unpublished.

#### Scenario: Late recording (AC-F43-01, AC-F43-02)
- **WHEN** a submission is confirmed 2h15m after the effective deadline
- **THEN** it is recorded late by 135 minutes / 1 day from server time, regardless of client clock

_Source: `docs/consolidated_functional_requirements.md` FR-145, FR-146, FR-147 · code: `backend/src/modules/workspace/submission.service.ts`_
