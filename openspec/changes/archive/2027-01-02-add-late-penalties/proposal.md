## Why

Slice 5 Steps 1–6 set deadlines, record lateness deadline-exact
(F-43) and let students request extensions, but a late submission
has no configured consequence. Step 7 (F-44) adds per
Programme+Session late-penalty rules, automatic calculation in the
submission transaction, and justified coordinator override/waiver
(BR-14). All 20 Slice 5 defaults approved 2027-01-01 (grace affects
penalty only decision 16, non-retroactive + disabled by default
decision 17, coordinator metadata-only decision 6, CLOSED
read-only decision 20). OD-05 remains open: modes/caps/grace are
configuration, defaulting to zero deduction.

## What Changes

- `GET|PUT /api/v1/coordinator/late-penalty-policy`,
  `POST /api/v1/coordinator/late-penalties/{penalty_id}/override` —
  PEP-confidential prefixes (IA/PA denied), scope from the bound
  appointment only (BR-03). Unconfigured policy reads back
  disabled/advisory zero with `is_configured=false`; PUT is full
  replacement (identical PUT is a no-op with no audit), writable
  UPCOMING+ACTIVE, CLOSED read-only, archived programme blocked.
- Consistency: enabled + `DISABLED_ADVISORY_ONLY` rejected; enabled
  mode requires rate > 0 and cap > 0 (cap 0 is not "no cap");
  disabled mode/flag calculates advisory-zero whatever is stored;
  grace ≤ 10,080 minutes; rate/cap NUMERIC(10,4) strings ≤ 100.0000.
- Calculation (FR-149) in the Step 3 submission transaction: every
  late submission records a penalty row (disabled/unconfigured =
  0.0000), on-time none, stored duration deadline-exact, penalty
  days `ceil(max(0, late − grace)/1440)`, flat/percentage rate×days
  (percentage = % of the 100-mark scale/day pending OD-05), fixed
  once, capped, exact integer ten-thousandths arithmetic. Rule
  changes never rewrite existing penalties (decision 17).
- Override (FR-150): coordinator of scope only (cross-scope 404),
  waive (carries no value) or adjust ≤ calculated, justification
  10–1,000 mandatory (AC-F44-03), re-override allowed with fresh
  justification, published results locked (BR-21), CLOSED/archived
  write-blocked.
- Audit `LATE_PENALTY_POLICY_UPDATED`/`LATE_PENALTY_OVERRIDDEN`
  previous+resulting values (FR-151, justification on override);
  students notified via `LATE_PENALTY_OVERRIDE_NOTIFICATION`
  outbox (summary + deep link, no justification/marks). Submission
  wire `late_penalty` populates with override status
  ACTIVE/OVERRIDDEN/WAIVED (FR-152).
- No schema changes.

## Impact

- New: `late-penalty.service/schemas/types/calculation`, coordinator
  late-penalty routes, shared DTOs, tests.
- Modified: submission hook + wire, workspace
  controller/dependencies/routes, app mounting, AGENTS.md note.
