# Tasks — add-late-penalties

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: policy update/response, override request, penalty, bounds constants
- [x] 1.2 Strict body/params schemas (NUMERIC strings, scope smuggling rejected, consistency rules)

## 2. Late-penalty service and calculation
- [x] 2.1 Policy GET default + PUT full replacement, no-op, write guard, audit (FR-148/FR-151)
- [x] 2.2 Calculation hook in submission transaction, grace/cap/modes, zero row when disabled (FR-149)
- [x] 2.3 Override/waive with justification, bounds, published/closed locks, audit + outbox (FR-150/FR-151)
- [x] 2.4 Submission wire penalty + override status (FR-152)

## 3. Wiring
- [x] 3.1 Controller handlers, coordinator routes under PEP-confidential prefixes, app mounting

## 4. Tests and verification
- [x] 4.1 Schema/calculation unit tests (grace/cap boundaries, modes, AC-F44-01)
- [x] 4.2 Integration: policy, calculation, non-retroactive, override AC-F44-02/03, cross-scope, closed
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist
- [x] 4.5 Archive openspec change after verification
