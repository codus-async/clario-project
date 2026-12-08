## 1. C-1 — MFA re-enrollment fence (design D1)

- [x] 1.1 Rewrite the flawed test at `auth.service.test.ts:1248-1261` so it asserts the real fence: `enrollMfa` refuses when `mfaEnrolled` is set, before seed generation or repository write (AC-F64-02; audit §4.1 C-1 box 3)
- [x] 1.2 Add fresh-login regression test: a newly authenticated session for an enrolled account cannot re-enroll; the original seed still verifies (AC-F64-02; audit §4.1 C-1 box 2)
- [x] 1.3 Add concurrency test: two concurrent `enrollMfa` calls — exactly one seed write (repository fenced on `mfa_enrolled = false`), the loser rejected with `VALIDATION_ERROR` (AC-F64-02; audit §4.1 C-1 box 2)
- [x] 1.4 Amend `docs/audits/slice1-security-audit.md` §4.1 C-1 boxes: record closure via the service-level fence, the deferred `mfa_confirmed_at` column (FR-223), and the residual no-self-service-re-enrollment gap (AC-F64-02)

## 2. H-1 — Dispatch rate limiter (design D2)

- [x] 2.1 Add `acquireDispatchSlot({ ip, identifier? })` to the protection store — atomic sliding-window counter under `clario:dispatch:*` keys (disjoint from `clario:login:*`), config thresholds `LOGIN_DISPATCH_*` — and wire it at the top of `activate`, `requestPasswordReset`, `resetPassword` in `auth.account.service.ts`, before any account lookup/DB/outbox write; thread `ip` from the controller (AC-F64-03; audit §4.1 H-1)
- [x] 2.2 Keep all three responses generic under suppression — no account-state leak (AC-F64-03; audit §4.1 H-1)
- [x] 2.3 Test: past dispatch threshold → generic response, zero outbox inserts, login keys unaffected (AC-F64-03; audit §4.1 H-1)

## 3. M-3 — Mount the MFA guard (design D3)

- [x] 3.1 Mount `requireMfaVerified` in `app.ts` for protected routes outside the PEP's `/api/v1` coverage, with the minimal PRE_MFA allowlist: MFA enroll/verify, logout, heartbeat, activation and password-reset flows (AC-F64-02, AC-F14-03; audit §4.1 M-3)
- [x] 3.2 Test: a PRE_MFA admin/coordinator session hitting a protected route outside `/api/v1` is challenged with `MFA_ENROLLMENT_REQUIRED`; allowlisted routes remain reachable (AC-F64-02, AC-F14-03; audit §4.1 M-3)

## 4. M-9 — Fail-closed confidentiality classification (design D4)

- [x] 4.1 Replace whole-path `includes()` classification in `pep.policy.ts` with explicit route metadata; unclassified protected routes deny admin contexts (AC-F66-01, AC-F66-02; audit §4.1 M-9)
- [x] 4.2 Test: a protected route with no classification entry is denied for IA/PA instead of defaulting to non-confidential (AC-F66-01; audit §4.1 M-9)

## 5. M-10 — BR-25 full assigned-role check (design D5)

- [x] 5.1 Key the Gate 2 confidentiality decision on the full `assignedRoles` set (deny if any assigned role is admin) and apply the same union check in `updateSessionContext` (`pep.policy.ts:433-449`) (AC-F14-01, AC-F66-02; audit §4.1 M-10)
- [x] 5.2 Test: PA+Coordinator dual-role account denied on a confidential path regardless of active role; admin→non-admin switch cannot bypass (AC-F14-01, AC-F66-02; audit §4.1 M-10)

## 6. Verify and close

- [x] 6.1 Targeted vitest: `src/tests/modules/auth src/tests/modules/access-control src/tests/middleware` all green
- [x] 6.2 Full CI per `AGENTS.md §5` (shared build → typecheck → lint → builds → backend test with Docker) all green
- [x] 6.3 `/check verify` against audit §4.1 boxes and §4.4 invariants — every box demonstrably met (live choreography on dev server: C-1 201 then 400 both session and fresh-login; H-1 six generic 202s with outbox delta exactly 5 and Redis `clario:dispatch:*` zcard 5; M-3 403 `MFA_ENROLLMENT_REQUIRED` vs allowlist 200; M-9 confidential and unclassified 403 `CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED`, non-confidential 404 gate-allowed; M-10 switch refused BR-25 and supervisor-active union probe denied; tenant-isolation 23/23)
- [x] 6.4 `openspec validate close-slice1-audit-blockers` passes; `opsx-sync` merges deltas; archive only after 6.3 passes (validate exit 0; FR-221/FR-224/FR-048/FR-230 merged into `openspec/specs/{auth,roles,access-control}/spec.md`)
- [x] 6.5 Update `openspec/specs/roles/spec.md` M-3 `_Note:` and refresh `thoughts/ledgers/` continuity; remediation commit `fix(slice-1): ...` (note updated via delta sync — M-3 no longer "open"; ledger `CONTINUITY_ses_dc1d.md` refreshed)
