## Why

Slice 4 Steps 1–2 register the cohort (F-19); registered students still
have no project. This is Slice 4 Step 3: F-21 allocation (individual +
group project shells, allocate-first), F-22 project groups and F-23
designated-submitter authority, so topic proposals (Step 4) and supervisor
assignment (Step 5) have a project to attach to. All 15 Slice 4 defaults
were user-approved 2027-01-01.

## What Changes

- `POST /coordinator/allocations/individual` (Module C): creates an
  INDIVIDUAL project shell in `TOPIC_PROPOSAL` lifecycle and marks the
  registration INDIVIDUAL/ALLOCATED. No individual-allocation notification
  event exists in the spec, so the side effect is the in-transaction audit
  record only (`INDIVIDUAL_PROJECT_ALLOCATED`).
- `GET|POST /coordinator/groups`, `GET /coordinator/groups/{group_id}`:
  group creation with a scope-unique group code (checked
  case-insensitively), at least two unallocated members, no size maximum
  (decision 6), and exactly one designated submitter who must be a member.
  The wire follows the Step 0 shared DTO
  (`member_student_registration_ids` +
  `designated_submitter_registration_ids`), a documented deviation from
  the REST example's `members[]` shape. Every member is notified
  (`PROJECT_GROUP_ASSIGNMENT_NOTIFICATION`, FR-075; the F-36 workspace is
  Slice 5) and the creation is audited (`PROJECT_GROUP_CREATED`).
- `PUT /coordinator/groups/{group_id}/submitter` (FR-078): full
  replacement of the submitter set; an empty set is rejected so a group
  always retains a submitter (AC-F23-03), the target must be an ACTIVE
  member, re-designating the current submitter is a no-op that writes no
  audit/notification, and a real transfer notifies the previous and new
  submitters only.
- Membership adjustment (FR-077/OD-01), documented REST deviations:
  `POST /coordinator/groups/{group_id}/members`,
  `POST .../members/{registration_id}/remove`,
  `POST .../members/{registration_id}/transfer`. Coordinator-only, only
  before topic approval (an APPROVED proposal or approved topic title
  blocks), mandatory 10–500-character justification recorded in audit,
  the group always retains at least two members (BR-07), removing or
  transferring the submitter requires a replacement from the remaining
  members, removed students return to UNASSIGNED awaiting topic, and a
  transfer writes source-removal and target-addition audit records and
  returns the source group.
- `GET /projects/{project_id}/group` (FR-076): the group roster (name,
  matriculation, email, submitter badge) by relationship — group member,
  assigned supervisor, coordinator-of-scope; IA/PA denied. The route is
  PEP-classified confidential. BR-08 formal-submission authority itself
  lands with the topic surface in Step 4 (Step 0 assertion helper).
- One active allocation per registration (FR-071) is enforced in-service
  under the per-institution lifecycle lock (no database unique exists);
  already-allocated and duplicate-code conflicts are validation field
  errors (Step 0 pin). Scope always comes from the re-loaded appointment
  (BR-03); CLOSED sessions deny writes while reads stay open.

## Capabilities

### New Capabilities

- `project-allocation`: FR-070/FR-071 allocation, FR-073 dashboard data,
  FR-074–FR-078 groups, roster, membership adjustment and submitter
  designation, FR-080 submitter authority boundary.

## Non-goals

- Topic proposals/review (Step 4), supervisor assignment (Step 5),
  reassignment (Step 6), F-17 oversight, F-26 workload limits, FR-053
  permitted programmes, client UI. Database schema/migration changes —
  none needed.

## Decisions where the baseline is silent

- Group-code uniqueness is checked case-insensitively in scope (the
  database unique is exact-match) so `CSC-GRP-01`/`csc-grp-01` cannot
  coexist as visually identical codes.
- Submitter transfer notifies previous + new submitter only; notifying
  every member with `is_designated_submitter: false` would mislead.
- Membership justification is bounded 10–500 characters, mirroring the
  reassignment reason; FR-077 mandates a justification but no length.
- Individual allocation is audit-only: no notification event is spec'd,
  and none is invented.
