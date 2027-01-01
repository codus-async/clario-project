# Workspace and Progress Specification

## Purpose

Behavioral index for Slice 5 Step 2 (F-28/F-31/F-36/F-38): project
workspace, supervisor dashboard and coordinator progress monitoring
read models. Normative requirements live in `/docs`; this file
records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-086] Unified project workspace by relationship
The system SHALL serve `GET /projects/{project_id}/workspace` to the
owner, active group members, the designated submitter, the assigned
supervisor (ACTIVE supervision history) and the coordinator of scope,
showing topic title/status, arrangement + roster + designated
submitter, assigned supervisor, programme guidelines, milestone
roadmap/deadlines and latest version/review status; cross-student and
cross-group reads SHALL deny 403 and IA/PA SHALL be denied. Defence
schedule and published result SHALL be present-but-null until those
slices, and no other member's individual scores SHALL serialise.

#### Scenario: Student workspace (AC-F28-01) and isolation (AC-F28-03)
- **WHEN** a student opens their workspace, then another student's
- **THEN** the first shows guidelines, topic status and milestones;
  the second is denied 403

_Source: `docs/consolidated_functional_requirements.md` FR-086, FR-121 · code: `backend/src/modules/coordinator/workspace-progress.service.ts`_

### Requirement: [FR-088] Supervisor dashboard of assigned projects
The system SHALL list only ACTIVE-history assigned projects on
`GET /supervisor/dashboard/projects`, filterable by programme,
session, milestone stage, pending action and overdue, with
pending-review and pending-extension counts per project.

#### Scenario: Assigned only (AC-F28-02, SEC-12)
- **WHEN** a supervisor with no assignments opens the dashboard
- **THEN** no projects are listed

_Source: `docs/consolidated_functional_requirements.md` FR-088, FR-100 · code: `backend/src/modules/coordinator/workspace-progress.service.ts`_

### Requirement: [FR-098] Authoritative milestone progress display
The system SHALL display per-milestone progress from
`project_milestone_states` with completed/total, current milestone,
deadline indicator (on track / due soon within 72h / overdue /
submitted late) and latest submission/review timestamps, consistently
across student, supervisor and coordinator views.

#### Scenario: Multi-level synchronisation (AC-F31-01 read side)
- **WHEN** milestone states change
- **THEN** workspace, dashboard and monitoring derive from the same rows

_Source: `docs/consolidated_functional_requirements.md` FR-098, FR-099 · code: `backend/src/modules/coordinator/workspace-progress.serializer.ts`_

### Requirement: [FR-101] Coordinator progress monitoring, metadata only
The system SHALL serve appointment-scoped aggregates and a filterable
project table on `GET /coordinator/progress-monitoring`, including
bottleneck filtering by milestone + progress state, exposing states,
counts, timestamps, names and matriculation only — no topic titles,
filenames, notes or feedback text.

#### Scenario: Bottleneck filter (AC-F31-02)
- **WHEN** the coordinator filters Milestone 2 + Revisions Requested
- **THEN** only matching projects in scope are listed, aggregates stay scope-wide

_Source: `docs/consolidated_functional_requirements.md` FR-101 · code: `backend/src/modules/coordinator/workspace-progress.service.ts`_

### Requirement: [FR-127] Group submission ledger distinguishes drafts
The system SHALL show every group member formal submission status,
latest version, submitter identity and server timestamp per milestone,
distinguishing shared working drafts from formal submissions; a
milestone with only a shared draft SHALL read not-yet-formally-submitted.

#### Scenario: Draft is not submission (AC-F38-01/02)
- **WHEN** a non-submitter views the ledger after the submitter submits Milestone 1 and a draft exists for Milestone 2
- **THEN** Milestone 1 shows submitted-by identity and Milestone 2 shows not yet formally submitted with the draft counted separately

_Source: `docs/consolidated_functional_requirements.md` FR-127, FR-128 · code: `backend/src/modules/coordinator/workspace-progress.service.ts`_
