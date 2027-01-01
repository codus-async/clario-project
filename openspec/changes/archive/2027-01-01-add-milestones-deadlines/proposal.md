## Why

Slice 5 Step 0 laid down document storage; supervision still has no
roadmap. Step 1 (F-29/F-30) gives the coordinator milestone
configuration and deadlines for their Programme+Session scope, the
per-project milestone states every later step (workspace, submissions,
review, extensions, reminders) reads and transitions, and programme
guidelines publication (FR-087). All 20 Slice 5 plan defaults were
approved 2027-01-01.

## What Changes

- `GET|POST /api/v1/coordinator/milestones`,
  `PATCH|DELETE /api/v1/coordinator/milestones/{id}`,
  `PUT /api/v1/coordinator/milestones/order`,
  `PUT /api/v1/coordinator/programme-guidelines` — coordinator-of-scope
  only (appointment re-loaded in-transaction, BR-03), PEP-confidential
  (IA/PA denied, decision 6). Ordered 1..N sequence, append-only
  creation, at most one FINAL_SUBMISSION and it must be last,
  case-insensitive title uniqueness, permitted extensions subset of
  the platform allow-list.
- Deadlines entered/displayed in the institution timezone with the
  label shown (FR-094), stored UTC, chronologically non-decreasing
  and inside the session dates (FR-095). Configuration writable in
  UPCOMING+ACTIVE, CLOSED read-only (decision 20); reads stay open.
- State materialisation: configuring a milestone creates
  `project_milestone_states` for every existing project in scope;
  allocation creates them for new projects; topic approval
  materialises any missing rows and unlocks Milestone 1 (FR-090).
  Initial gating: seq 1 unlocked only after topic approval, k>1 only
  after k-1 APPROVED.
- Deadline changes propagate to states with no approved extension
  and re-evaluate `is_overdue` (FR-096/FR-097); extension-protected
  states keep their effective deadline. Deadline set/change notifies
  affected project students + assigned supervisors via outbox
  (summary + deep link only).
- Edit guards (FR-091, decision 7): deletion only when no submissions
  and no project states/extension requests reference the milestone
  (sequence renumbered contiguously); reordering blocked once any
  submission exists in scope or any state has unlocked; milestone
  type cannot change after submissions. No-op patch/guidelines/
  reorder writes no audit.
- Programme guidelines on the programme-level column (decision 8);
  audit carries presence/length only, never content. Every mutation
  audited in-transaction with previous/resulting config values
  (FR-280).
- Zero schema changes.

## Impact

- Affected specs: milestones (new).
- Slice 4 files touched: allocation service (state materialisation
  hook), topic-proposal service (Milestone 1 unlock hook).
- No client changes; reminder/overdue scheduling remains Step 8 —
  this step maintains `is_overdue` derivation on writes only.
