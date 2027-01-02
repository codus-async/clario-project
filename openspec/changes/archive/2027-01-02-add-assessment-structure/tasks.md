# Tasks — add-assessment-structure

## 1. Shared contracts and boundary schemas
- [x] 1.1 Shared DTOs: criterion/band, update request, response, defaults, bounds
- [x] 1.2 Shared cross-field validator (sums, tiling, pass boundary, mean-only)
- [x] 1.3 Strict snake_case body schema (NUMERIC strings, scope smuggling rejected)

## 2. Assessment-structure service
- [x] 2.1 GET defaults + PUT full replacement, no-op, audit previous/resulting, no outbox (FR-172)
- [x] 2.2 Lock check + is_locked materialisation (FR-177, decision 3)
- [x] 2.3 CLOSED carve-out write guard, archived programme block (decision 20)

## 3. Wiring
- [x] 3.1 Controller handlers, coordinator routes under PEP-confidential prefix, app mounting

## 4. Tests and verification
- [x] 4.1 Schema unit tests (sums AC-F51-02, tiling, straddle, mean-only, strictness)
- [x] 4.2 Integration: defaults/round-trip AC-F51-01, lock AC-F51-03, draft no-lock, closed, denial
- [x] 4.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local harness
- [x] 4.4 HTTP smoke on built dist
- [x] 4.5 Archive openspec change after verification
