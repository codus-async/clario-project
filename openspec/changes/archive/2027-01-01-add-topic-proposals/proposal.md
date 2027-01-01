## Why

Slice 4 Steps 1–3 register the cohort and allocate individual/group
project shells (F-19, F-21–F-23); no topic can yet be proposed on those
shells. This is Slice 4 Step 4: F-20 topic proposals and review
(FR-063–FR-069), the first confidential academic content in the system.
All 15 Slice 4 defaults were user-approved 2027-01-01 (allocate-first,
exactly one designated submitter, one active proposal, alternative
acceptance via revised proposal for final sign-off, exact-title duplicate
warning, email-only notifications, zero schema changes).

## What Changes

- `POST /projects/{project_id}/topic-proposals` (FR-063): the individual
  owner or the group's single designated submitter submits a proposal
  (title 10–300, problem statement 50–3,000, objectives 20–2,000,
  methodology required, keywords optional). Non-designated members are
  denied with `BR_08_DESIGNATED_SUBMITTER_ONLY` (AC-F23-02's topic
  surface). Status is `SUBMITTED_AWAITING_SUPERVISOR`, or
  `UNDER_SUPERVISOR_REVIEW` when a supervisor is already assigned
  (FR-064). One active proposal per project (decision 9 narrows FR-063's
  "one or more"), enforced under the per-institution lifecycle lock.
  Revisions link via `parent_proposal_id` to the rejected proposal
  (FR-067); an exact normalized-title match against another project in
  the scope returns a non-blocking `duplicate_title_warning`
  (decision 10). Coordinators of scope (or the assigned supervisor) are
  notified via the outbox, summary + deep link only (FR-064/FR-248).
- `GET /projects/{project_id}/topic-proposals` (FR-065): proposal history
  for owner/group members, the assigned supervisor and the
  coordinator-of-scope, resolved by relationship; IA/PA denied by PEP
  classification and per-project authorization (FR-056/BR-25).
- `POST .../{proposal_id}/decision` (FR-066): assigned supervisor only
  (BR-26 — coordinators monitor, never decide). APPROVE locks
  `approved_topic_title`, supersedes other pending proposals and moves
  the project to `ACTIVE_SUPERVISION`; REJECT requires feedback
  20–2,000 (AC-F20-03); SUGGEST_ALTERNATIVE requires alternative
  title/description/rationale. Every decision is audited
  (`TOPIC_PROPOSAL_DECIDED`, IDs/status/decision only) and the
  student/group is notified via the outbox (F-75).
- `POST .../{proposal_id}/alternative-response` (FR-068, OD-02
  decision 8): owner/designated submitter only. ACCEPT carries the full
  revised proposal fields (the alternative captures only
  title/description/rationale, so the student supplies
  problem statement/objectives/methodology; the title defaults to the
  alternative title) and creates a new iteration in
  `UNDER_SUPERVISOR_REVIEW` for final sign-off — never auto-approval —
  superseding the alternative-suggested proposal. DECLINE marks the
  proposal `REJECTED` awaiting a revised submission. The supervisor is
  notified either way.
- `GET /coordinator/topic-proposals` (FR-069): read-only monitoring list
  of the appointment scope's projects with derived topic status,
  filterable by the FR-069 vocabulary including `NO_TOPIC_PROPOSED`,
  searchable by group code / student name / matriculation number,
  cursor-paginated. No topic content serialises here.
- Writes pass the Step 0 guard (CLOSED session read-only AC-F12-03,
  archived programme 409); reads stay open. Membership adjustment
  (Step 3) is already blocked after approval (OD-01) and is verified
  against real approved topics in this step's tests. Supervisor
  assignment (Step 5) is untouched; until it lands, decisions are
  reachable only where an ACTIVE supervision history row exists.

## Capabilities

### New Capabilities

- `topic-proposals`: FR-063–FR-069 submission, history, supervisor
  decision, revision, alternative response and coordinator monitoring.

### Modified Capabilities

- None. The `project-allocation` FR-080 submitter boundary gains its
  enforcement surface here without changing its requirements.

## Impact

- Backend: new topic-proposal service/schemas/serializer/types in
  `backend/src/modules/coordinator/`, controller + route wiring,
  AGENTS.md module note. Audit codes and outbox events/templates were
  registered in Step 0; this step adds their producers.
- Shared contracts: alternative-response DTO gains the revised-proposal
  fields required on ACCEPT; topic proposal DTO gains
  `duplicateTitleWarning`; coordinator monitoring DTO added.
- No schema/migration changes, no new dependencies.
