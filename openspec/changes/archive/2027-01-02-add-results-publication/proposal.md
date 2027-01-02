# Why

Slice 6 Step 7 (F-59–F-62): the final academic-lifecycle step.
Coordinators approve consolidated results (including re-approval
after post-approval edits), publish them per project, students
see their own anonymised-examiner breakdown, and completion
status closes the lifecycle — including a FAIL outcome. All 20
Slice 6 defaults approved 2027-01-02 (per-project publication
with programme warning decision 17, examiner anonymity
decision 18, FAIL completes decision 19, CLOSED-session
carve-out decision 20).

# What Changes

- `POST /coordinator/projects/approve-results` and
  `POST /coordinator/projects/publish-results` — bulk
  `project_ids`, strict Zod (scope smuggling rejected),
  all-or-nothing per call under the institution lifecycle lock
  (concurrent approve/publish exactly-one, loser 409),
  coordinator appointment scope, cross-scope/missing
  indistinguishable 404, IA/PA PEP-denied.
- Approval requires CONSOLIDATED_PENDING_APPROVAL or
  PENDING_COORDINATOR_REAPPROVAL with a consolidated result for
  every roster student and a complete assessment set; lifecycle
  RESULTS_APPROVED, approved_by/at recorded, audit
  RESULT_APPROVED. Already-approved/published is 409
  RESULT_APPROVAL_STATE_CONFLICT (no idempotent replay, no
  revoke endpoint — FR-207's revert path is the post-approval
  assessment edit).
- Publication requires approval for the selected projects only
  (decision 17/FR-208); programme completeness returns as a
  warning. Atomically per project: PUBLISHED + published_by/at,
  lifecycle RESULTS_PUBLISHED or COMPLETED (conditions 1–4),
  consolidated rows published with cond_* materialised, sheets
  PUBLISHED_LOCKED (BR-21, project status flips first for the
  safeguard trigger), audit RESULT_PUBLISHED, one outbox
  notification per student (summary + deep link, no
  scores/grade/outcome/feedback).
- `GET /student/projects/{id}/result-breakdown` — own only:
  components, penalty, gross/net/final, grade/outcome,
  supervisor named (own score/feedback/criteria), examiners
  anonymised "Examiner 1/2" with no id/name (decision 18),
  group members never see each other's supervisor data
  (FR-121/FR-214). Own-but-unpublished is 403
  RESULT_NOT_PUBLISHED (FR-215).
- `GET /student/projects/{id}/completion-status` — five literal
  FR-216 flags, readable pre-publication, outcome/grade only
  once published; terminal COMPLETED on publication when
  conditions 1–4 hold including FAIL (decision 19:
  all_conditions_met/condition 5 stay honestly false for FAIL).
- Workspace `published_result` live for the owning student
  only; coordinator/supervisor/other members null.
- CLOSED-session approve/publish writable (decision 20),
  archived programme 409, student reads served. Audit
  IDs/scores/status only, never feedback. Zero schema changes.

# Impact

- New: results-publication service/schemas/types, student-result
  service/schemas/types, completion-conditions helper, shared
  approval/publication/breakdown/completion DTOs, audit actions,
  error codes, outbox event + template, tests.
- Modified: coordinator + workspace controllers/routes/
  dependencies, app mounting (/api/v1/student), workspace
  serializer/service, PEP test pins, AGENTS.md note.
- Slice 6 complete. Remaining P0: in-app notifications
  F-72–F-75, payments F-67–F-69 (gateway choice), backup F-83.
