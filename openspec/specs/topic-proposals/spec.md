# Topic Proposals Specification

## Purpose

Behavioral index for F-20 topic proposals and review (Slice 4 Step 4):
submission on allocate-first project shells, assigned-supervisor
decisions, revisions, alternative-topic response and coordinator
monitoring. The normative requirements, acceptance criteria and
business rules live in `/docs`; this file records only what shipped
and points back by ID.

## Requirements

### Requirement: [FR-063] Topic proposal submission by owner or designated submitter
The system SHALL allow the individual project owner, or the group's
single designated submitter, to submit a topic proposal on an allocated
project shell (`POST /projects/{project_id}/topic-proposals`) capturing
title (10–300 chars), problem statement (50–3,000), objectives
(20–2,000), methodology (required) and optional keywords; a
non-designated group member SHALL be denied with
`BR_08_DESIGNATED_SUBMITTER_ONLY`, at most one proposal per project
SHALL be active (submitted, under review or alternative-suggested) at a
time, and an exact normalized-title match against another project in
the same Programme and Session SHALL return a non-blocking duplicate
warning.

#### Scenario: Owner submits before supervisor assignment (AC-F20-01)
- **WHEN** an allocated student with no assigned supervisor submits a
  valid proposal
- **THEN** the proposal is recorded as `SUBMITTED_AWAITING_SUPERVISOR`,
  visible to the coordinator of scope, and the coordinator is notified
  via the outbox without topic content

_Source: `docs/consolidated_functional_requirements.md` FR-063 · BR-04, BR-08 · code: `backend/src/modules/coordinator/topic-proposal.service.ts`_

### Requirement: [FR-064] Proposal status and notification on submission
The system SHALL set a submitted proposal to
`SUBMITTED_AWAITING_SUPERVISOR` when no supervisor is assigned and
`UNDER_SUPERVISOR_REVIEW` when one is, SHALL make it visible to the
coordinator of scope, and SHALL notify the coordinator(s) of scope (or
the assigned supervisor) through the transactional outbox with summary
context and a deep link only, never topic content.

#### Scenario: Revision under assigned supervisor
- **WHEN** a student submits a proposal on a project with an ACTIVE
  assigned supervisor
- **THEN** the proposal is `UNDER_SUPERVISOR_REVIEW` and the supervisor
  is notified

_Source: `docs/consolidated_functional_requirements.md` FR-064 · FR-248 · code: `backend/src/modules/coordinator/topic-proposal.service.ts`_

### Requirement: [FR-065] Proposal history by relationship
The system SHALL expose a project's proposal history, feedback and
alternative suggestions (`GET /projects/{project_id}/topic-proposals`)
only to the owner, group members, the assigned supervisor (ACTIVE
supervision history) and the coordinator of scope, resolved by
relationship; Institutional/Platform Admins and unrelated actors SHALL
be denied.

#### Scenario: IA blocked from topic content (FR-056)
- **WHEN** an Institutional Admin requests a project's topic proposals
- **THEN** the request is denied and no topic content is returned

_Source: `docs/consolidated_functional_requirements.md` FR-065 · FR-056, BR-25, SEC-12 · code: `backend/src/modules/coordinator/topic-proposal.service.ts`, `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-066] Supervisor topic decision
The system SHALL allow only the assigned supervisor to decide a pending
proposal (`POST .../{proposal_id}/decision`): APPROVE locks the
proposed title as the project's official `approved_topic_title`,
supersedes any other pending proposals and moves the project to
`ACTIVE_SUPERVISION`; REJECT requires feedback of 20–2,000 chars;
SUGGEST_ALTERNATIVE requires an alternative title, description and
rationale. Coordinators SHALL have no decision rights (BR-26). Every
decision SHALL be audited in-transaction with IDs/status/decision only
and the student/group notified via the outbox.

#### Scenario: Approval locks the official title (AC-F20-02)
- **WHEN** the assigned supervisor approves a pending proposal
- **THEN** the proposal is `APPROVED`, the project title is locked, an
  audit record exists and the student/group is notified

#### Scenario: Rejection without feedback blocked (AC-F20-03)
- **WHEN** the supervisor attempts to reject without feedback
- **THEN** the request is rejected at the boundary and the proposal is
  unchanged

_Source: `docs/consolidated_functional_requirements.md` FR-066 · BR-26, NFR-AUD · code: `backend/src/modules/coordinator/topic-proposal.service.ts`_

### Requirement: [FR-067] Revision after rejection
The system SHALL allow the owner or designated submitter to submit a
revised proposal after rejection, linked to the rejected proposal via
`parent_proposal_id` with the full history preserved; the revision
SHALL enter `UNDER_SUPERVISOR_REVIEW` when a supervisor is assigned and
the supervisor SHALL be notified.

#### Scenario: Revised proposal linked to rejection (AC-F20-04)
- **WHEN** a student whose proposal was rejected submits a revision
- **THEN** the new iteration links to the rejected proposal, the
  original remains in history with its feedback, and the supervisor is
  notified

_Source: `docs/consolidated_functional_requirements.md` FR-067 · BR-08, BR-11 · code: `backend/src/modules/coordinator/topic-proposal.service.ts`_

### Requirement: [FR-068] Alternative topic response
The system SHALL allow the owner or designated submitter to respond to
a suggested alternative (`POST .../{proposal_id}/alternative-response`):
ACCEPT, carrying the full revised proposal fields, creates a new
iteration (title defaulting to the alternative title) in
`UNDER_SUPERVISOR_REVIEW` for final supervisor sign-off — never
auto-approval (OD-02) — and supersedes the alternative-suggested
proposal; DECLINE marks the proposal `REJECTED` awaiting a revised
submission. The supervisor SHALL be notified either way and the
response audited.

#### Scenario: Accept requires final sign-off
- **WHEN** the student accepts the alternative with revised proposal
  fields
- **THEN** a new pending iteration exists for supervisor sign-off and
  the project title is not yet locked

_Source: `docs/consolidated_functional_requirements.md` FR-068 · OD-02 · code: `backend/src/modules/coordinator/topic-proposal.service.ts`_

### Requirement: [FR-069] Coordinator topic monitoring
The system SHALL provide the coordinator a read-only monitoring list
(`GET /coordinator/topic-proposals`) of their appointment scope's
projects with derived topic status, filterable by the FR-069 vocabulary
including `NO_TOPIC_PROPOSED`, without serialising topic content.

#### Scenario: Filter by topic status
- **WHEN** the coordinator filters the monitoring list by a topic status
- **THEN** only scope projects whose latest proposal carries that
  status (or none, for `NO_TOPIC_PROPOSED`) are returned

_Source: `docs/consolidated_functional_requirements.md` FR-069 · BR-03, BR-26 · code: `backend/src/modules/coordinator/topic-proposal.service.ts`_
