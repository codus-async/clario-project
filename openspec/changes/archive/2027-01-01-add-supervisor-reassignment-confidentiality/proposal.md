## Why

Slice 4 Steps 0–5 register the cohort, allocate project shells, collect
and decide topic proposals, and assign supervisors (F-19–F-24); a
supervisor who goes on leave (flagged by FR-055 in Step 5) still cannot
be replaced, and the F-18 confidentiality classification has never had
a full-route sweep. This is Slice 4 Step 6, the final step: F-27
supervisor reassignment (FR-084/FR-085) plus F-18/F-17 hardening
(FR-056–FR-058). All 15 Slice 4 defaults were user-approved 2027-01-01
(reassignment reason 10–500, A→B→A allowed, results-published block,
notifications to new + former + student/group, topic status unchanged
— decision 12; F-17 oversight deferred, IA keeps F-09–F-16 metadata
only — decision 14; zero schema changes).

## What Changes

- `POST /coordinator/projects/{project_id}/reassign-supervisor`
  (FR-084): body `supervisor_record_id` + mandatory `reason` 10–500
  chars, strict Zod (scope smuggling rejected), scope from the
  appointment re-loaded in-transaction (BR-03), Step 0 write guard
  (CLOSED/archived 409, revoked 403). Gates: project in appointment
  scope (cross-scope 404), ACTIVE supervisor exists (else validation
  error — use F-24), new supervisor passes the F-24 gates (in-tenant,
  AVAILABLE, ACTIVE account, active PROJECT_SUPERVISOR role), new ≠
  current, new supervisor not a sitting ACTIVE examiner on the project
  (`409 BR_16_EXAMINER_SUPERVISOR_CONFLICT`, FR-162/BR-16),
  results-published block (decision 12).
- Atomic handover under the per-institution lifecycle lock (FR-085):
  former history row → `REASSIGNED_HISTORICAL` with
  ended_at/by/reason (existing columns), new ACTIVE row,
  `current_supervisor_user_id` sync, topic status/approvals preserved
  (BR-10), A→B→A allowed, both supervisors retained in history so
  neither can ever examine (BR-16/AC-F27-02), former access revoked
  immediately via ACTIVE-history relationship (SEC-12/AC-F27-01),
  `SUPERVISOR_REASSIGNED` audit (reason as justification, IDs/status
  snapshots only), outbox notifications to new + former + every
  student (summary + deep link, no topic content/reason). Event,
  template and audit code were registered in Step 0.
- F-18 sweep: every mounted route's PEP classification pinned in
  tests — IA/PA denied `403 CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED` on
  confidential surfaces including the new reassignment route, dual
  IA+Supervisor denied in any context (BR-25), admin/metadata routes
  stay reachable (FR-057). Two gaps fixed: the `/api/v1/projects`
  metadata rule is depth-capped so unknown deeper record routes fall
  through to unclassified (admin denied) instead of inheriting
  non-confidential; a deep `platform` segment no longer reclassifies
  academic routes as platform surfaces. No IA project endpoint
  (F-17 deferred, decision 14); no `/projects` metadata handler or
  serializer exists to leak academic content.
- Programme archive guard extended: cohort registrations in ACTIVE
  sessions block archiving even when unallocated and appointments are
  revoked (UPCOMING-session registrations do not block — plan Step 6
  says ACTIVE).

## Capabilities

### New Capabilities

- `supervisor-reassignment`: FR-084/FR-085 reassignment, FR-162
  examiner-conflict block, handover/history semantics.

### Modified Capabilities

- `access-control`: F-18 classification sweep pins + the two
  classification-gap fixes (FR-056–FR-058).
- `institution-structure`: programme archive guard covers ACTIVE-
  session cohort registrations (FR-033).

## Impact

- Backend: reassignment method on the supervisor-assignment service,
  wire schema/serializer/types, controller + route, PEP classifier
  depth cap + platform-segment fix, programme archive guard,
  AGENTS.md module note.
- Shared contracts: reassignment result DTO (request DTO existed from
  Step 0).
- No schema/migration changes, no new dependencies.
