## Context

Slice 1 shipped F-64/F-65 (auth) and F-66 (PEP); the security audit
(`docs/audits/slice1-security-audit.md` §4.1) left five blockers open. Two are
partially addressed by uncommitted work already in the tree (C-1 fence), three
are untouched (H-1, M-3, M-9, M-10 — M-3's guard is defined but never mounted).
The architecture baseline (`docs/clario_mvp_system_design_and_architecture.md`)
and approved defaults (`docs/clario_mvp_implementation_defaults.md`) already
decide rate-limit storage (Redis sliding window), MFA enforcement semantics
(SEC-06) and PEP placement; this design only records the decisions those
baselines do not make.

## Goals / Non-Goals

**Goals:**
- Close audit §4.1 blockers C-1, H-1, M-3, M-9, M-10 with regression tests
- Pilot the full opsx loop (propose → apply → verify → sync → archive)

**Non-Goals:**
- §4.2/§4.3 hardening, FR-223 recovery flow, schema changes, client work
  (see proposal)

## Decisions

### D1 — C-1 closes on the service-level `mfaEnrolled` fence, not a new column
The audit checklist literally asks for `mfa_confirmed_at`/`mfa_confirmed` +
migration. The uncommitted work already fences `enrollMfa` on `mfaEnrolled`
(`auth.service.ts:548`), which is *stricter*: enrollment is refused as soon as a
seed exists, regardless of confirmation state. No code reads a confirmation
column today, so adding it would ship dead schema through the 5-step AGENTS §7
process.
**Decision:** keep the fence, rewrite the flawed test
(`auth.service.test.ts:1248-1261`), add fresh-login + concurrency tests, and
amend the audit §4.1 C-1 boxes to record closure + the deferred column.
**Alternative rejected:** audit-literal column — dead schema now; the column
returns with FR-223 IA-assisted recovery, where a real confirmed-state
transition exists. **This is a deliberate /docs deviation** (audit checkbox
amendment), recorded in the proposal Non-goals and applied only to the audit
file.

### D2 — H-1 is a windowed dispatch counter with a disjoint key namespace
`acquireVerificationSlot` bounds *concurrency* (in-flight Argon2id work); it
cannot stop the actual H-1 threat — a sequential script firing hundreds of
activation/reset requests, each acquiring and releasing a slot in turn. The
mail-flood bound must be a **count per window**.
**Decision:** new `acquireDispatchSlot({ ip, identifier? })` on the protection
store: an atomic Lua sliding window (ZSET per IP, per identifier, process-wide)
under `clario:dispatch:*` keys — disjoint from every `clario:login:*` key, so
a dispatch throttle can never lock an account out of its own login (the
`requestPasswordReset` docstring's SEC-04 constraint). Wired at the top of
`activate`, `requestPasswordReset`, `resetPassword`, before any account
lookup, DB write or outbox insert. Suppression is indistinguishable: forgot
returns its normal generic acknowledgement (no outbox row), activate/reset
return the standard invalid-token error. Thresholds are configuration-driven
(`LOGIN_DISPATCH_*`, window 15 min, 5 per IP/identifier, 200 global).
**Alternative rejected:** verification-slot reuse (concurrency ≠ rate, see
above); login failure counters (would lock the account out of login —
explicitly forbidden by the same docstring).

### D3 — M-3 mounts `requireMfaVerified` at the app level with a minimal PRE_MFA allowlist
The guard exists (`auth.dependencies.ts:71`) but nothing mounts it; PEP only
covers `/api/v1` with `/api/v1/auth` exempt (`pep.policy.ts:47-50`), so any
route outside the prefix runs with no MFA challenge.
**Decision:** mount a `createMfaRouteGuard` (session + `assertMfaSatisfied`)
in `app.ts` *before* the auth router, skipping only (a) paths the PEP already
gates — injected as an `isPepCovered` predicate so each request resolves its
session exactly once — and (b) the minimal PRE_MFA allowlist: MFA enroll/
verify, logout, heartbeat, the activation/reset flows **and `login` itself**
(the unauthenticated flows must work precisely when there is no verified
session; D3's original list omitted `login`, which would have 401'd every
login — recorded here as the implementation amendment). `/session/context`
is not on the list, so it stays challenged. The guard's denial code is
`MFA_ENROLLMENT_REQUIRED`, the REST contract §1.3 domain code (the auth
flow's `assertMfaSatisfied` was aligned to it; `MFA_CHALLENGE_REQUIRED`
remains only the `next_step` value).
**Alternative rejected:** per-router mounting — easy to forget on future
routers; fail-open by omission. The full allowlist hardening (M-4) is §4.2 and
stays out of scope.

### D4 — M-9 classifies confidentiality from explicit route metadata, fail-closed
Current classification uses whole-path `includes()` needles
(`pep.policy.ts:51-63,100-106,145,150`): a route with no matching needle
defaults to non-confidential (fail-open), and needle collisions can misclassify.
**Decision:** explicit per-route classification metadata consulted by the gate;
unclassified protected routes deny admin contexts (fail-closed).
**Alternative rejected:** per-segment matching — still string-heuristic, just
finer-grained; metadata makes the security decision reviewable in one table.

### D5 — M-10 keys BR-25 on the full `assignedRoles` set
Gate 2's confidentiality decision reads only `activeRole`
(`pep.policy.ts:433-449`), so a dual-role PA+Coordinator account switches to the
academic active role and bypasses the admin confidentiality block; the same
narrowing exists in `updateSessionContext`.
**Decision:** evaluate BR-25 against the union of assigned roles (deny if any
assigned role is admin), in both the PEP gate and the session-context switch.
**Alternative rejected:** blocking admin+academic dual-role assignments —
BR-16/AC-F14-01 explicitly allow them.

## Risks / Trade-offs

- [Audit box amended rather than implemented literally] → amendment text
  records the stricter fence, the residual gap, and the FR-223 deferral; the
  re-audit (§4.2 round) re-checks it.
- [Guard mount could break pre-MFA flows] → minimal allowlist (D3) + existing
  auth integration tests run in CI before merge.
- [Fail-closed classification may deny legitimately open routes] → classification
  table is explicit and reviewed alongside the route inventory; unclassified ⇒
  deny is the intended default for admin contexts only.
- [Disjoint dispatch keys add config surface] → reuse existing
  `LoginProtectionConfig` with a second threshold block, no new dependency.

## Migration Plan

None — no schema, contract or dependency changes. Rollback is a plain revert of
the remediation commit.

## Open Questions

None — D1 approved by the user; D2–D5 follow the audit's prescribed fixes.
