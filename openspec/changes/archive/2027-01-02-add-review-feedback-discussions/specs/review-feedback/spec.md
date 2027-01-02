# Review, Feedback and Discussions Specification

## Purpose

Behavioral index for Slice 5 Step 4 (F-33/F-34): supervisor review
decisions, formal feedback and version-bound discussions. Normative
requirements live in `/docs`; this file records only what shipped and
points back by ID.

## Requirements

### Requirement: [FR-109] Assigned-supervisor review decision
The system SHALL accept `POST /projects/{project_id}/submissions/{version_id}/review`
only from the assigned supervisor (ACTIVE history) for the latest
version in `SUBMITTED_AWAITING_REVIEW`, recording APPROVED,
REVISIONS_REQUESTED or REJECTED with reviewer and timestamp (FR-110);
coordinator, former supervisor, student and IA/PA SHALL be denied,
and a superseded or decided version SHALL conflict (409).

#### Scenario: Approval unlocks next milestone (AC-F33-01)
- **WHEN** the assigned supervisor approves Milestone 1's submission
- **THEN** Milestone 1 is APPROVED with the approved version recorded, Milestone 2 unlocks, audit is written and students are notified

_Source: `docs/consolidated_functional_requirements.md` FR-109, FR-110 · code: `backend/src/modules/workspace/review.service.ts`_

### Requirement: [FR-111] Formal feedback bound to the version
The system SHALL store supervisor feedback as a
`FORMAL_REVIEW_FEEDBACK` discussion entry on the reviewed version,
optionally with an annotated attachment validated by the Step 0
pipeline; feedback SHALL be mandatory and substantive on revisions
and rejection (AC-F33-03).

#### Scenario: Revisions re-open resubmission (AC-F33-02)
- **WHEN** the supervisor requests revisions with feedback
- **THEN** the state is REVISIONS_REQUESTED, the next milestone stays locked, and the student can submit Version 2

_Source: `docs/consolidated_functional_requirements.md` FR-106, FR-111 · code: `backend/src/modules/workspace/review.service.ts`_

### Requirement: [FR-107] Examination document derivation
The system SHALL derive the examination document as the approved
version of the FINAL_SUBMISSION milestone, leaving lifecycle at
`FINAL_SUBMITTED` on final approval.

_Source: `docs/consolidated_functional_requirements.md` FR-107 · code: `backend/src/modules/workspace/review.service.ts`_

### Requirement: [FR-112] Version-bound discussions only
The system SHALL allow the assigned supervisor and any active group
member to post and read chronological discussion entries bound to a
specific submission version, SHALL NOT provide free-floating chat
(BR-27), and SHALL block coordinators and IA/PA from reading and
posting (FR-114). Entries are append-only; counterpart notification
carries summary + deep link only (FR-115).

#### Scenario: Contextual thread (AC-F34-01)
- **WHEN** the supervisor posts formal feedback and a group member replies on that version
- **THEN** both entries appear chronologically in the version thread with author and timestamp

_Source: `docs/consolidated_functional_requirements.md` FR-112–FR-115 · code: `backend/src/modules/workspace/review.service.ts`_
