## Why

Slice 6 (examination, defence, assessment, results) cannot score
anything until the rubric exists. Step 0 (F-51) adds per
Programme+Session assessment-structure configuration: component
maxima, criteria, grade bands, consolidation and rounding, locking
once assessments are submitted. All 20 Slice 6 defaults approved
2027-01-02 (locking decision 3, strict sums/tiling decision 4,
arithmetic-mean only decision 15, CLOSED carve-out decision 20).

## What Changes

- `GET|PUT /api/v1/coordinator/assessment-structure` —
  PEP-confidential prefix (IA/PA denied), scope from the bound
  appointment only (BR-03). Unconfigured scopes read back the
  approved defaults with `is_configured=false` (30/40/30 = 100,
  pass 45, one criterion per component, default A–F bands); PUT is
  full replacement, identical PUT is a no-op with no audit.
- Validation (strict Zod over the JSONB shapes): components sum to
  the total (FR-173), criteria per component sum to the component
  maximum with unique ids/sequence orders (FR-174), grade bands
  tile [0, total] min-inclusive/max-exclusive without straddling
  the pass mark and with consistent PASS/FAIL outcomes (FR-175),
  consolidation ARITHMETIC_MEAN only (decision 15), rounding mode
  configurable (FR-176), optional supervisor-assessment due date
  (OD-07). Marks are NUMERIC(10,4) strings, never floats.
- Locking (FR-177, decision 3): once any supervisor/examiner
  assessment in scope is SUBMITTED/PUBLISHED_LOCKED the structure
  is immutable — `is_locked` materialised, differing PUT rejected
  409 `ASSESSMENT_STRUCTURE_LOCKED`, identical PUT stays a no-op.
  Drafts do not lock; draft invalidation on criteria change lands
  with the assessment steps (Steps 4–5).
- CLOSED sessions stay writable under the narrow examination/
  results carve-out (decision 20); archived programmes block.
- Audit `ASSESSMENT_STRUCTURE_UPDATED` previous/resulting config;
  no outbox (config, not an academic event).
- No schema changes.

## Impact

- New: `assessment-structure.service/schemas/types`, coordinator
  assessment-structure routes, shared DTOs + validator, tests.
- Modified: workspace controller/dependencies/routes, app
  mounting, PEP classification, coordinator-scope examination
  write guard, error codes, audit actions, AGENTS.md note.
