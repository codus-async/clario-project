# Milestones Specification

## Purpose

Behavioral index for Slice 5 Step 1 (F-29/F-30): coordinator
milestone configuration, deadlines, programme guidelines, and
per-project milestone state materialisation. Normative requirements
live in `/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-089] Ordered milestone sequence per Programme+Session
The system SHALL let a coordinator configure an ordered 1..N milestone
sequence for exactly their appointment scope (append-only creation),
with title, description/requirements, type and permitted file formats;
at most one FINAL_SUBMISSION milestone SHALL exist and it SHALL be
last, and titles SHALL be unique in scope case-insensitively.

#### Scenario: Sequential configuration (AC-F29-01)
- **WHEN** the coordinator configures Chapter 1, Chapter 2 & 3, and a
  FINAL_SUBMISSION milestone
- **THEN** the ordered structure is saved for the scope and listed in
  sequence with state counts

_Source: `docs/consolidated_functional_requirements.md` FR-089 · code: `backend/src/modules/coordinator/milestone.service.ts`_

### Requirement: [FR-090] Sequential gating and state materialisation
The system SHALL maintain a `project_milestone_states` row per project
per milestone (created at milestone configuration, at allocation, and
as a topic-approval backstop), with Milestone 1 unlocked only after
topic approval and milestone k>1 only after k-1 is APPROVED.

#### Scenario: Topic approval unlocks Milestone 1
- **WHEN** the assigned supervisor approves the topic proposal
- **THEN** the sequence-1 state becomes IN_PROGRESS_NOT_SUBMITTED and
  later milestones remain LOCKED

_Source: `docs/consolidated_functional_requirements.md` FR-090, FR-098 · code: `backend/src/modules/coordinator/milestone-state.ts`_

### Requirement: [FR-091] Edit, delete and reorder guards
The system SHALL allow editing milestone configuration in place and
appending milestones, SHALL block deletion of a milestone referenced
by submissions, project states or extension requests (AC-F29-03), and
SHALL block reordering once submissions exist in scope or any state
has unlocked; sequence numbers SHALL remain contiguous 1..N.

#### Scenario: Deleting a milestone with submissions is blocked (AC-F29-03)
- **WHEN** the coordinator deletes a milestone with a submission version
- **THEN** the request is rejected and history is preserved

_Source: `docs/consolidated_functional_requirements.md` FR-091 · code: `backend/src/modules/coordinator/milestone.service.ts`_

### Requirement: [FR-093] Deadlines in institution timezone, chronological, in-session
The system SHALL accept deadlines as offset-bearing instants, store
them UTC, display them with the institution timezone label (FR-094),
and reject deadlines that break sequence chronology or fall outside
the academic session dates (FR-095, AC-F30-02). Configuration SHALL
be writable in UPCOMING+ACTIVE sessions and read-only in CLOSED.

#### Scenario: Out-of-order deadline rejected (AC-F30-02)
- **WHEN** Milestone 2's deadline is set earlier than Milestone 1's
- **THEN** the request is rejected with a chronological validation error

_Source: `docs/consolidated_functional_requirements.md` FR-093–FR-095 · code: `backend/src/modules/coordinator/milestone.service.ts`_

### Requirement: [FR-096] Effective-deadline propagation
The system SHALL initialise each state's effective deadline to the
programme deadline and propagate programme deadline changes to states
with no approved extension, re-evaluating overdue; extension-protected
states SHALL keep their effective deadline. Deadline set/change SHALL
notify affected project students and assigned supervisors via the
outbox and be audited with previous/resulting values (FR-097, FR-280).

#### Scenario: Extension-protected state is untouched
- **WHEN** the programme deadline moves and one project holds an
  approved extension
- **THEN** other states follow the new deadline and the protected
  state's effective deadline is unchanged

_Source: `docs/consolidated_functional_requirements.md` FR-096, FR-097 · code: `backend/src/modules/coordinator/milestone.service.ts`_

### Requirement: [FR-087] Programme guidelines publication
The system SHALL let the coordinator publish programme project
guidelines on the programme-level column (decision 8), returned with
the milestone list; audit SHALL record presence/length only, never
guidelines content.

#### Scenario: Guidelines publish and clear
- **WHEN** the coordinator PUTs markdown, then null
- **THEN** the list reflects the text, then no guidelines

_Source: `docs/consolidated_functional_requirements.md` FR-087 · code: `backend/src/modules/coordinator/milestone.service.ts`_
