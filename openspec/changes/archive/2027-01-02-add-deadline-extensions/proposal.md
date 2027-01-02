## Why

Slice 5 Steps 1–5 set deadlines and let students submit against
them, but a student who needs more time has no route except missing
the deadline. Step 6 (F-42) adds the two-tier extension chain:
student requests, supervisor recommends, coordinator approves
(BR-15). All 20 Slice 5 defaults approved 2027-01-01 (any member
may request decision 14, one open request decision 15, coordinator
metadata-only with evidence exception decision 6, ACTIVE-session
writes decision 20).

## What Changes

- `POST|GET /api/v1/projects/{project_id}/extensions`,
  `GET .../extensions/{extension_id}`,
  `POST .../extensions/{extension_id}/supervisor-recommendation`,
  `GET /api/v1/coordinator/extensions`,
  `POST /api/v1/coordinator/extensions/{extension_id}/decision` —
  PEP-confidential prefixes (IA/PA denied), relationship-resolved.
- Request: owner or any active group member (FR-140, decision 14),
  justification 10–2,000, optional evidence via Step 0 pipeline
  (`EXTENSION_EVIDENCE`, Idempotency-Key with a file, replay returns
  the original request); requested date after the current effective
  deadline and in the future (AC-F42-03); one open request per
  project+milestone (decision 15).
- Recommendation: assigned supervisor only, mandatory comments,
  optional adjusted date on RECOMMEND (FR-142).
- Decision: coordinator of scope only, mandatory comments;
  approval without a recommendation conflicts (AC-F42-02).
  Approval updates the effective deadline, re-evaluates overdue
  (late versions stay late), and reschedules
  `scheduled_deadline_jobs` for Step 8 (FR-143).
- Coordinator payloads metadata-only (reason/comments null,
  decision 6) except evidence download; students track full
  history + comments (FR-144); former supervisor denied.
- Audit `EXTENSION_REQUESTED/RECOMMENDED/DECIDED` (IDs/status/dates
  only); Step 0 outbox events notify supervisor, coordinators and
  students (summary + deep link, no reason/comment text).
- No schema changes.

## Impact

- New: `extension.service/schemas/types`, project + coordinator
  extension routes, shared DTOs, tests.
- Modified: workspace controller/dependencies/routes, app mounting,
  AGENTS.md note.
