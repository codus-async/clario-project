# Deadline Extensions Specification

## Purpose

Behavioral index for Slice 5 Step 6 (F-42): two-tier deadline
extension requests, recommendation, coordinator decision and
effective-deadline updates. Normative requirements live in `/docs`;
this file records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-140] Any member requests an extension
The system SHALL allow the owner or any active group member to
request an extension for one milestone with a justification and
optional supporting evidence, the requested deadline after the
current effective deadline, with at most one open request per
project+milestone.

#### Scenario: Requested date before current deadline (AC-F42-03)
- **WHEN** a student requests a deadline on or before the effective deadline
- **THEN** the request is rejected with a validation error

_Source: `docs/consolidated_functional_requirements.md` FR-140, FR-141 · code: `backend/src/modules/workspace/extension.service.ts`_

### Requirement: [FR-142] Supervisor recommends or declines
The system SHALL allow only the assigned supervisor to recommend
(with optional adjusted deadline) or decline a pending request,
with mandatory comments either way.

_Source: `docs/consolidated_functional_requirements.md` FR-142 · code: `backend/src/modules/workspace/extension.service.ts`_

### Requirement: [FR-143] Coordinator decides recommended requests
The system SHALL allow the coordinator of scope to approve or
reject only supervisor-recommended requests; approval SHALL update
the effective deadline, re-evaluate overdue and reschedule
deadline jobs atomically.

#### Scenario: End-to-end approval (AC-F42-01)
- **WHEN** a student requests, the supervisor recommends and the coordinator approves
- **THEN** the effective deadline moves, audit is logged, and a later submission before the new deadline is on time

#### Scenario: No approval without recommendation (AC-F42-02)
- **WHEN** the coordinator tries to decide a pending or declined request
- **THEN** the decision conflicts and nothing changes

_Source: `docs/consolidated_functional_requirements.md` FR-143 · code: `backend/src/modules/workspace/extension.service.ts`_

### Requirement: [FR-144] Students track history and comments
The system SHALL let students/group members list and read their
extension requests with full status history and comments, while
coordinator payloads remain metadata-only except evidence download.

_Source: `docs/consolidated_functional_requirements.md` FR-144 · code: `backend/src/modules/workspace/extension.service.ts`_
