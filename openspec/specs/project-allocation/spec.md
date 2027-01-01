# Project Allocation Specification

## Purpose

Behavioral index for F-21 allocation, F-22 project groups and F-23
designated-submitter authority (Slice 4 Step 3): allocate-first project
shells, group creation/roster, submitter designation and pre-approval
membership adjustment. The normative requirements, acceptance criteria
and business rules live in `/docs`; this file records only what shipped
and points back by ID.

## Requirements

### Requirement: [FR-070] Allocate registered students to individual or group projects
The system SHALL allow a Project Coordinator to allocate a registered,
unallocated student of their appointed (Programme, Academic Session)
cohort to an Individual project (`POST /coordinator/allocations/individual`)
or, with at least one other unallocated student, to a Group project
(`POST /coordinator/groups`), creating the project shell in
`TOPIC_PROPOSAL` lifecycle before any topic exists (allocate-first);
programme/session/tenant SHALL never be accepted from path or body
(BR-03), INVITED students SHALL be allocatable and DEACTIVATED students
SHALL be rejected, and every allocation SHALL be audited in-transaction
with IDs/status only.

#### Scenario: Individual and group allocation (AC-F21-01)
- **WHEN** a coordinator allocates one student individually and three
  students to a group
- **THEN** distinct INDIVIDUAL and GROUP project shells exist, the
  registrations are ALLOCATED with coherent project/group references, and
  audit records exist for both allocations

_Source: `docs/consolidated_functional_requirements.md` FR-070 · BR-03, BR-04 · code: `backend/src/modules/coordinator/allocation-group.service.ts`_

### Requirement: [FR-071] One active project per student per cohort
The system SHALL reject allocating a student who already holds an active
project in the same Programme and Session — individually or as a group
member — as a validation field error, enforced under the per-institution
lifecycle lock so concurrent allocations of the same student yield
exactly one project.

#### Scenario: Double allocation rejected (AC-F21-02)
- **WHEN** a coordinator attempts a second allocation (individual or
  group) for an already-allocated student, including concurrently
- **THEN** the second allocation is rejected and no second project exists

_Source: `docs/consolidated_functional_requirements.md` FR-071 · code: `backend/src/modules/coordinator/allocation-group.service.ts`_

### Requirement: [FR-073] Allocation dashboard data
The system SHALL expose allocation state on the cohort roster and group
list — arrangement type, cohort status, project/group references, group
code, designated-submitter flag, topic status and assigned supervisor —
derived from ACTIVE membership and supervision records, without academic
content.

#### Scenario: Roster reflects allocation
- **WHEN** a coordinator lists the cohort after allocation
- **THEN** each allocated student shows their arrangement, group code and
  submitter flag

_Source: `docs/consolidated_functional_requirements.md` FR-073 · code: `backend/src/modules/coordinator/cohort-student.service.ts`, `backend/src/modules/coordinator/allocation-group.serializer.ts`_

### Requirement: [FR-074] Group creation with unique code and designated submitter
The system SHALL create a project group with a code unique within the
(Programme, Session) scope (checked case-insensitively), at least two
unallocated members (BR-07), no maximum size, and exactly one designated
submitter who is a member (BR-08); duplicate members and scope fields
SHALL be rejected at the boundary.

#### Scenario: Minimum group size (AC-F22-02)
- **WHEN** a coordinator submits a group with one member, no submitter,
  or two submitters
- **THEN** the request is rejected before any data is written

_Source: `docs/consolidated_functional_requirements.md` FR-074 · BR-07, BR-08 · code: `backend/src/modules/coordinator/schemas/allocation-groups.schemas.ts`, `backend/src/modules/coordinator/allocation-group.service.ts`_

### Requirement: [FR-075] Notify group members of assignment
The system SHALL notify every group member of their assignment through
the transactional outbox (`PROJECT_GROUP_ASSIGNMENT_NOTIFICATION`,
summary + deep link only, no academic content); the F-36 workspace
surface is Slice 5.

#### Scenario: Members notified on creation (AC-F22-01)
- **WHEN** a group is created
- **THEN** one assignment notification per member is queued in the same
  transaction

_Source: `docs/consolidated_functional_requirements.md` FR-075 · FR-248 · code: `backend/src/modules/coordinator/allocation-group.service.ts`_

### Requirement: [FR-076] Group roster visibility by relationship
The system SHALL expose the group roster (name, matriculation number,
email, designated-submitter badge) to group members, the assigned
supervisor and the coordinator of the scope (`GET /projects/{id}/group`,
PEP-confidential), and SHALL deny it to other students and to
Institutional/Platform Admins (F-18/BR-25).

#### Scenario: Non-member denied (AC-F22-01)
- **WHEN** a student who is not a group member, or an Institutional
  Admin, requests the roster
- **THEN** the request is denied and no roster data is returned

_Source: `docs/consolidated_functional_requirements.md` FR-076 · SEC-11, BR-25 · code: `backend/src/modules/coordinator/allocation-group.service.ts`, `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-077] Membership adjustment before topic approval only
The system SHALL allow the coordinator — never students (AC-F22-03) — to
add, remove or transfer group members only before topic approval
(OD-01), with a mandatory justification recorded in the audit record;
the group SHALL retain at least two members and a designated submitter
(replacement required when the submitter leaves), removed students
SHALL return to unallocated, and every affected student SHALL be
notified via the outbox.

#### Scenario: Adjustment blocked after approval
- **WHEN** a coordinator attempts a membership change on a group whose
  topic is approved
- **THEN** the change is rejected and membership is unchanged

_Source: `docs/consolidated_functional_requirements.md` FR-077 · OD-01, BR-07 · code: `backend/src/modules/coordinator/allocation-group.service.ts`_

### Requirement: [FR-078] Designated submitter designation and transfer
The system SHALL allow the coordinator to replace a group's designated
submitter (`PUT /coordinator/groups/{group_id}/submitter`) with exactly
one ACTIVE member; an empty submitter set SHALL be rejected so the group
always retains a submitter (AC-F23-03), the transfer SHALL be audited,
and the previous and new submitters SHALL be notified.

#### Scenario: Submitter transfer
- **WHEN** the coordinator designates a different member as submitter
- **THEN** exactly one member holds the submitter flag, an audit record
  exists, and both affected students are notified

_Source: `docs/consolidated_functional_requirements.md` FR-078 · BR-08 · code: `backend/src/modules/coordinator/allocation-group.service.ts`_

### Requirement: [FR-080] Formal submission authority boundary
The system SHALL record exactly one designated submitter per group as
the only member authorised for formal submissions (BR-08); enforcement
on the topic-proposal surface lands in Step 4 via the Step 0
per-project authorization assertion.

#### Scenario: Submitter recorded for Step 4 enforcement
- **WHEN** a group is created or its submitter transferred
- **THEN** exactly one ACTIVE member carries the submitter designation
  that Step 4 submission endpoints will assert

_Source: `docs/consolidated_functional_requirements.md` FR-079, FR-080 · BR-08 · code: `backend/src/modules/coordinator/project-access.ts`_
