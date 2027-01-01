## Why

Slice 4 Steps 1–4 register the cohort, allocate project shells and
collect topic proposals (F-19–F-23, F-20); proposals sit in
`SUBMITTED_AWAITING_SUPERVISOR` with no way to assign the supervisor who
decides them. This is Slice 4 Step 5: F-24 supervisor assignment
(FR-081–FR-083) plus F-25-lite read-only workload counts, making Step 4
decisions reachable end-to-end. All 15 Slice 4 defaults were
user-approved 2027-01-01 (allocate-first, bulk all-or-nothing gated on
a current submitted proposal, F-25-lite counts with F-26 limits and
FR-053 permitted programmes deferred, email-only notifications, zero
schema changes).

## What Changes

- `GET /coordinator/supervisors` (F-24 selector, F-25-lite): only
  assignable supervisors — AVAILABLE eligibility (AC-F16-02), ACTIVE
  account, active PROJECT_SUPERVISOR role — institution-wide (FR-053
  deferred, no department gate), with derived institution-wide
  `active_assigned_projects_count`, search + department filter, cursor
  pagination. Email/institutional ID are not serialised.
- `POST /coordinator/projects/assign-supervisor` (FR-081/FR-082):
  single + bulk (≤1,000 project IDs, duplicates rejected),
  all-or-nothing under the per-institution lifecycle lock
  (decision 11). Gates: every project in the appointment scope
  (BR-03), lifecycle `TOPIC_PROPOSAL`, no existing ACTIVE assignment
  (assigning over a supervisor is rejected — change is F-27
  reassignment, Step 6), current proposal
  `SUBMITTED_AWAITING_SUPERVISOR` only (BR-04/BR-05,
  `BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR`; rejected/superseded/
  alternative-suggested do not satisfy), supervisor AVAILABLE
  (AC-F16-02/FR-055) + ACTIVE + role-holding.
- Effects per project in one transaction (FR-083): ACTIVE
  supervision-history row (access thereafter by relationship,
  SEC-12), `current_supervisor_user_id` sync, proposal →
  `UNDER_SUPERVISOR_REVIEW`, `SUPERVISOR_ASSIGNED` audit (IDs/status
  only), outbox notifications to the supervisor and every student on
  the project (summary + deep link, never topic content).
- FR-055 flagging: cohort roster, group and topic-monitoring wires
  gain `assigned_supervisor_eligibility_status` so coordinators spot
  UNAVAILABLE_ON_LEAVE/INACTIVE assignments and trigger F-27.
- Writes pass the Step 0 guard (CLOSED read-only AC-F12-03, archived
  programme 409, revoked appointment 403); selector reads stay open.
  IA/PA denied by PEP classification of the coordinator prefix.
  Reassignment (Step 6) untouched.

## Capabilities

### New Capabilities

- `supervisor-assignment`: FR-081–FR-083 selector, single/bulk
  assignment, eligibility/topic gates, workload counts, FR-055
  flagging.

### Modified Capabilities

- None. Roster/group/monitoring wires gain an additive eligibility
  field; their requirements are unchanged.

## Impact

- Backend: new supervisor-assignment service/schemas/serializer/types
  in `backend/src/modules/coordinator/`, controller + route wiring,
  eligibility derivation in cohort/allocation/topic services,
  AGENTS.md module note. Audit code and outbox event/template were
  registered in Step 0; this step adds their producer.
- Shared contracts: selector item/list and assignment result DTOs;
  `assignedSupervisorEligibilityStatus` on roster/group/monitoring
  DTOs; assign request capped at 1,000 project IDs.
- No schema/migration changes, no new dependencies.
