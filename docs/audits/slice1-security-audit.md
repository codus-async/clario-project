# Slice 1 Security & Architecture Audit — Authentication, Sessions & Access Control (F-64 / F-65 / F-66)

- **Audit date:** 2026-11-19
- **Scope:** Completed Slice 1 implementation of F-64 (User Authentication), F-65 (Session Management), F-66 (Role & Scope-Based Access Control / PEP), plus PostgreSQL RLS tenant isolation.
- **Method:** Static, read-only source review. No application code was modified. Findings were cross-checked against `AGENTS.md` invariants and the normative `/docs` specifications (FR-219–231, SEC-01–20, BR-01/02/03/25, BR-NEW-01–04, the Five-Gate PEP design, and implementation defaults §7/§15).
- **Line numbers:** Anchored to the reviewed source at audit time. Where a grep/read cycle returned an approximate anchor, the cited line is within ±5 of the true location; the quoted code is verbatim.

---

## 1. Executive Summary

### 1.1 Verdict

> **FAIL — Slice 2 readiness is NOT approved.**

Slice 1 implements a genuinely strong security foundation (Argon2id with enumeration-resistant dummy verification, AES-256-GCM TOTP encryption, atomic recovery-code consumption, correct five-gate ordering, forced RLS with `SET LOCAL` GUC binding, and role-based session timeouts). However, **one Critical authentication bypass** and **one High unthrottled-side-effect flaw** must be remediated before any protected feature is built on top of this layer. A further ten Medium findings represent real defense-in-depth gaps in MFA isolation, revocation, and BR-25 confidentiality.

### 1.2 Finding counts by severity

| Severity | Count | Finding IDs |
|---|---:|---|
| **Critical** | 1 | C-1 |
| **High** | 1 | H-1 |
| **Medium** | 10 | M-1 … M-10 |
| **Low** | 7 | L-1 … L-7 |
| **Total** | **19** | |

### 1.3 Headline findings

- **C-1 (Critical):** Any actor who knows a user's password can **replace that user's TOTP seed and recovery codes** via `POST /mfa/enroll` on a fresh login, then authenticate with their own authenticator. This is a complete MFA bypass for PA, IA, and PC accounts — precisely the roles MFA is mandated to protect (SEC-06 / FR-222). The existing unit test encodes the flawed assumption that enables it.
- **H-1 (High):** `/activate`, `/password/forgot`, and `/password/reset` have **no per-IP or per-identifier rate limiting**, enabling mailbox flooding and unbounded outbox/DB growth. SEC-04/05 rate limiting exists only on the login path.
- **M-10 / M-9 (Medium):** BR-25's "unconditional" confidentiality block is keyed on the *active* role and on path-substring classification — both can be evaded (dual-role role-switch; unclassified grade routes).
- **M-7 (Medium):** Revocation on deactivation / role / appointment / tenant changes is *lazy* (next-request revalidation), not the immediate key-deletion the architecture specifies.

### 1.4 What is working (no action required)

These protections were verified present and correct; they are documented in full in §4 of each area breakdown and must be preserved:

- Generic authentication failure with **dummy Argon2id work** on all pre-KDF rejection paths (no timing/enumeration oracle).
- Argon2id `m=64 MiB, t=3, p=4`; **case/whitespace-normalized** protection keys; disjoint IP vs. identifier Redis namespaces; escalating, non-permanent lockout with verification slots.
- **AES-256-GCM TOTP secret encryption** with account-bound AAD; recovery codes stored as SHA-256 digests and consumed via an **atomic compare-and-swap**.
- Correct **five-gate PEP order** with per-gate security-event logging; header values bound to persisted session state and re-verified in the active tenant.
- **Forced RLS** on 33 tenant tables with `SET LOCAL app.current_institution_id` (+ related GUCs) and `SET LOCAL ROLE clario_app_role` inside every tenant transaction; transaction-scoped GUCs cannot leak across pooled connections.
- Role-based inactivity timeouts (30/60 min), 12 h absolute lifetime, Redis TTL synchronization, and fail-closed session parsing.

---

## 2. Detailed Findings Table

| ID | Sev | Feature / Rule | File Path & Line | Loophole / Failure Vector (brief) | Defensive Remediation (brief) | Missing Regression Test (brief) |
|---|---|---|---|---|---|---|
| **C-1** | Critical | F-65 §2.1, SEC-06, FR-224, AC-F64-02 | `auth.service.ts:537-558`; `prisma-mfa.repository.ts:94-110`; `auth.routes.ts:58-63` | Fresh PRE_MFA login bypasses the only guard (`mfaVerified`), overwriting an enrolled account's seed + recovery codes; attacker then verifies with their own code | Add account-level `mfa_verified_at`; fence `enroll()` on it; gate re-enrollment on current TOTP/recovery code + password | "Fresh login of enrolled account cannot re-enroll; original seed still verifies" |
| **H-1** | High | F-64, SEC-05, FR-220 | `auth.routes.ts:76-90`; `auth.account.service.ts:194-244` | No rate limit on activate/forgot/reset → mail flood, outbox/DB growth | Separate dispatch limiter namespace keyed on IP + normalized identifier before any DB write | "Reset requests throttle to generic 202 with zero outbox inserts past threshold" |
| **M-1** | Medium | F-64, SEC-05 | `config/env.ts:115`; `app.ts:17`; `redis-login-protection.store.ts:12-23` | Misconfigured `TRUST_PROXY_HOPS` lets XFF forge the per-IP lockout key | Pin exact hop count, strip XFF at edge, validate `req.ip`, startup assertion | "Spoofed XFF does not change the `ip:` key when hops=0" |
| **M-2** | Medium | F-65 §2.2, SEC-06 | `auth.totp.ts:34-35,202-214`; `auth.service.ts:651-657` | TOTP code replayable ~90 s (±1 step, no counter consumption) | Persist `mfa_last_totp_counter`, accept only strictly greater counter, atomic update | "Same TOTP code cannot verify two challenges in one step" |
| **M-3** | Medium | F-65 §4, FR-048/222 | `auth.dependencies.ts:71`; `app.ts:27-28`; `pep.policy.ts:47-50` | `requireMfaVerified` never mounted; MFA enforced only on `/api/v1` PEP path | Mount MFA guard on all full-access routes; enforce per-router, not path-prefix | "Protected route outside `/api/v1` still challenges PRE_MFA session" |
| **M-4** | Medium | F-65 §4, FR-221 | `auth.routes.ts` (`/session/context`, `/session/heartbeat`); `auth.service.ts:508-520` | PRE_MFA token can switch active role and refresh TTL before verifying MFA | Allowlist PRE_MFA routes; forbid role change while unverified; cap challenge TTL | "PRE_MFA `/session/context` denied; only enroll/verify/logout/heartbeat reachable" |
| **M-5** | Medium | F-65 §2.2, SEC-06 | `auth.service.ts` `verifyMfa` slot acquisition (`mfa:verify:` keys) | userId-keyed verify lockout lets attacker DoS victim's MFA completion | Key slots on (userId, IP) + high-threshold userId dimension; exempt recovery path | "5 wrong codes from one IP don't block a correct code from another IP" |
| **M-6** | Medium | SEC-07, F-65 §15 | `auth.service.ts:684-693,779-812`; `auth.controller.ts:198-203` | Session ID not rotated on MFA upgrade or role switch → leaked PRE_MFA id becomes full id | Generate new `randomUUID()` on upgrade/switch, revoke old pair, return new cookie | "After verifyMfa the pre-MFA id is rejected; only new id resolves" |
| **M-7** | Medium | F-65, SEC-07, FR-227 | `auth.service.ts:963-1001,1018-1058` (lazy checks); absent write paths | Deactivation / role / appointment / tenant changes have no push revocation; sessions live until next request | Emit domain events → worker calls `revokeAllSessions` / `revokeTenantSessions` in same transaction/outbox | "Removing appointment revokes all sessions without waiting for a request" |
| **M-8** | Medium | F-66 gate 4, BR-01, AC-F66-01 | `app.ts:28`; `pep.middleware.ts:139`; `pep.policy.ts:177-212` | `req.params` is `{}` at root-mounted PEP → route-param tenant addressing unchecked | Mount PEP per-router after param parsing; recursively scan body/query | "Tenant id in a nonstandard param is caught by gate 4" |
| **M-9** | Medium | F-66 gate 4b, BR-25, SEC-14/15 | `pep.policy.ts:51-63,100-106,145,150` | Confidentiality uses whole-path `includes()`; unclassified grade/score routes pass gate 4b | Attach explicit route confidentiality metadata; default unclassified academic routes to confidential; use `segmentsOf` | "Grade route with no confidential needle is denied for IA/PA" |
| **M-10** | Medium | BR-25, F-66 gate 2/4b | `pep.policy.ts:433-449`; `auth.service.ts` `updateSessionContext` | Dual-role PA/IA switches `activeRole` to non-blocked role → bypasses "unconditional" BR-25 | Check the full `assignedRoles` set, not only `activeRole`; forbid admin→non-admin switch for BR-25 | "PA + Coordinator dual-role denied on confidential path regardless of active role" |
| **L-1** | Low | F-64, SEC-05 | `docs/clario_mvp_schema.sql:520-521`; `redis-login-protection.store.ts` | Lockout is Redis-only; DB columns never written → flush clears all lockouts | Mirror to `users.failed_login_attempts/locked_until` or enable Redis AOF + alerting | "Lockout survives a Redis restart / DB mirror written" |
| **L-2** | Low | F-64, F-71 | `prisma-account.repository.ts:159-200` | Superseded reset tokens leave live encrypted outbox payloads | Bind outbox AAD to token version; re-verify hash at dispatch; mark prior rows superseded | "Second reset request prevents dispatch of the first payload" |
| **L-3** | Low | SEC-03, F-64 | `compromised-password-checker.ts:71-242` | Static local breach list; unlisted weak passwords pass (documented MVP allowance) | Integrate k-anonymity breach service; keep local list as floor | None required for MVP |
| **L-4** | Low | FR-224 | `auth.controller.ts:158-174` | MFA seed/recovery codes returned without `Cache-Control: no-store` | Set `no-store`/`Pragma: no-cache` on all auth responses | "`/mfa/enroll` response carries `no-store`" |
| **L-5** | Low | SEC-07, F-65 | `auth.routes.ts:52-57`; `auth.service.ts:508-520` | Heartbeat extends PRE_MFA sessions up to 12 h absolute | Short challenge-specific absolute deadline; refuse heartbeat while unverified | "PRE_MFA heartbeat cannot extend beyond challenge cap" |
| **L-6** | Low | F-65, SEC-07 | `auth.service.ts:491-502,1214-1239` | `logout` returns success when only one of two revocation stores succeeded | Return partial-failure status + schedule retry; keep cross-check failsafe | "Partial revocation returns non-success and schedules retry" |
| **L-7** | Low | BR-01, SEC-09, AGENTS §3.6 | `docs/clario_mvp_schema.sql:1541-1552,1231`; `prisma-account.repository.ts:187-200` | `transactional_outbox_events` outside forced RLS list | Add to RLS with relay role/GUC, or document + enforce institution binding precondition | "Outbox event cannot use a different `institution_id` than the account" |

---

## 3. Detailed Findings Breakdown

### Area 1 — Credential & Enumeration Hardening (F-64)

#### C-1 — CRITICAL — MFA re-enrollment overwrites an enrolled account's authenticator

- **Feature/Rule:** F-65 §2.1, SEC-06, FR-224, AC-F64-02 (root cause sits in the F-64/F-65 auth service).
- **File path & line:** `backend/src/modules/auth/auth.service.ts:537-558`; `backend/src/infrastructure/auth/prisma-mfa.repository.ts:94-110`; `backend/src/modules/auth/auth.routes.ts:58-63`; schema `docs/clario_mvp_schema.sql:516-519`.
- **Evidence (verbatim):**
  - `auth.service.ts:540` — the *sole* guard: `if (state.mfaVerified) { throw new AppError(ERROR_CODES.VALIDATION_ERROR, "MFA is already enrolled and verified for this session."); }`
  - `auth.service.ts:553-558` — no `mfaEnrolled` / account-level check before `this.mfa.enroll(...)`.
  - `prisma-mfa.repository.ts:100-108` — `updateMany({ where: { id: input.userId, account_status: "ACTIVE" }, data: { mfa_enrolled: true, mfa_secret_encrypted: envelope, mfa_recovery_codes_hash: input.recoveryCodeHashes, ... } })` — unconditional overwrite.
  - `auth.service.ts:409` — `mfaVerified: false` on every login.
  - `docs/clario_mvp_schema.sql:516-519` — `users` has `mfa_required`, `mfa_enrolled`, `mfa_secret_encrypted`, `mfa_recovery_codes_hash` but **no account-level "MFA confirmed" column**.
- **Concrete loophole / failure vector:**
  1. Attacker knows the victim's password (phish / reuse / breach) but not the TOTP seed.
  2. `POST /login` → session `{ mfaVerified: false, mfaEnrolled: true }`.
  3. `POST /mfa/enroll` → guard passes (session not verified); repository overwrites the seed and all ten recovery-code digests. The victim's authenticator is now dead.
  4. `POST /mfa/verify` with the attacker's code → `mfaVerified: true`.
  5. PEP gate 3 passes → full PA/IA/PC access. The source comment at `auth.service.ts:532-535` claims re-binding "never *after* verification" is prevented, but a fresh session is never verified, so the claim does not hold.
- **Exact defensive remediation:**
  - Add `users.mfa_verified_at TIMESTAMPTZ` (or `mfa_confirmed BOOLEAN`), set only on first successful `verifyMfa` (`auth.service.ts:684-690`), never cleared by `enrollMfa`. Per `AGENTS.md §7`, a schema change requires the Prisma schema edit, a new migration, syncing `docs/clario_mvp_schema.sql`, `db:generate`, and updating the 44-table/90-index/7-trigger counts if applicable.
  - In `enrollMfa`, reject when `state.mfaEnrolled === true` **and** the account confirmation flag is set; return a distinct error directing to a dedicated re-enrollment flow. Preserve "repeat before first verification" only while the flag is null.
  - Conditional DB write: add `mfa_verified_at: null` to the `where` of `prisma-mfa.repository.ts:100-108` so two concurrent PRE_MFA sessions cannot both re-bind.
  - Implement re-enrollment as a separate endpoint requiring a valid **current** TOTP or unused recovery code plus fresh password verification; revoke all other sessions on success.
- **Missing regression test:** `auth.service.test.ts` — "an already-enrolled account logging in fresh cannot call `enrollMfa`; stored seed and recovery digests are unchanged and `verifyMfa` with the original seed still succeeds." Plus a two-concurrent-PRE_MFA-session race test. The existing test at `auth.service.test.ts:1248-1261` encodes the flawed assumption and must be rewritten, not merely supplemented.

#### H-1 — HIGH — Unthrottled activation, forgot-password and reset endpoints

- **Feature/Rule:** F-64, SEC-05, FR-220.
- **File path & line:** `backend/src/modules/auth/auth.routes.ts:76-90`; `backend/src/modules/auth/auth.account.service.ts:194-244`.
- **Evidence (verbatim):** `auth.routes.ts:76-90` mounts `/activate`, `/password/forgot`, `/password/reset` with only a body validator. `auth.account.service.ts:194-198` comment: *"The dispatch rate limit ... belongs to the transactional-email feature (F-71) ... deliberately not reused here."* `requestPasswordReset` contains no `protection.check` / `recordFailure` / IP-keyed limiter.
- **Concrete loophole / failure vector:** Any client can POST `/password/forgot` for arbitrary identifiers without limit. Each call generates a 256-bit token, updates `users.password_reset_token_hash`, and inserts a `transactional_outbox_events` row (`prisma-account.repository.ts:157-200`). Result: mailbox flooding, unbounded outbox/DB growth, cost amplification. `/activate` has the same gap. Responses are generic, so there is no enumeration oracle — but the side-effect amplifier is real.
- **Exact defensive remediation:** Add a **separate** dispatch limiter namespace (e.g. `reset:req:ip:` / `reset:req:id:` in `RedisLoginProtectionStore`) with a low threshold (e.g. 3 / 15 min), keyed on `req.ip` and the normalized identifier, invoked at the top of `requestPasswordReset` and `activate` **before any DB write**. Keep it disjoint from `login:` / `mfa:verify:` keys so a reset request never locks login. Return the same generic 202 / generic activation error on throttle to preserve non-enumeration. (If F-71 owns dispatch limiting, that control must be wired and verified here — it is not present in Slice 1.)
- **Missing regression test:** `auth.account.service.test.ts` — "throttles repeated password-reset requests from one IP/identifier, returns the identical generic 202, and performs zero outbox inserts after the threshold."

#### M-1 — MEDIUM — IP-spoofing via `TRUST_PROXY_HOPS` / `X-Forwarded-For`

- **Feature/Rule:** F-64, SEC-05.
- **File path & line:** `backend/src/config/env.ts:115`; `backend/src/app.ts:17`; `backend/src/infrastructure/auth/redis-login-protection.store.ts:12-23`; `auth.service.ts:100-103`.
- **Evidence:** `env.ts:115` `TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0)`; `app.ts:17` `app.set("trust proxy", env.TRUST_PROXY_HOPS)`. Identifier and IP keys are lowercased/trimmed (`auth.service.ts:100-103`, `normalizeIp`), but the IP value is not validated.
- **Concrete loophole / failure vector:** Effective config is the safe default `0` (`.env.example:14` also `0`), so XFF spoofing is not exploitable today. But if deployed behind a proxy with hops set **higher than the real hop count**, a client-supplied XFF becomes `req.ip`, the key for the sliding failure window, escalation, lockout and verification slots. Rotating the forged IP evades the IP dimension of adaptive lockout (the per-identifier dimension still applies).
- **Exact defensive remediation:** Keep `0` unless a trusted proxy exists; set the exact hop count; strip/overwrite client XFF at the edge; add a startup assertion in non-dev that rejects a nonzero value without a known proxy; validate `req.ip` with `isIP()` and fall back to a constant sentinel if invalid.
- **Missing regression test:** config/middleware test — "with hops=0 a spoofed XFF does not change the `ip:` protection key"; plus "an invalid `req.ip` never becomes a Redis lockout key."

#### L-1 — LOW — Redis-only lockout durability

- **Feature/Rule:** F-64, SEC-05.
- **File path & line:** `docs/clario_mvp_schema.sql:520-521` (`failed_login_attempts`, `locked_until`); `redis-login-protection.store.ts:12-23`; `auth.dependencies.ts:43`.
- **Concrete loophole / failure vector:** A Redis flush/restart silently clears all failure windows, escalation levels and lockouts; no durable record. Fail-closed behavior on Redis *unavailability* is present (`auth.service.ts:1246-1257`, `SERVICE_UNAVAILABLE`), but data loss ≠ unavailability.
- **Exact defensive remediation:** Mirror lockout state into `users.failed_login_attempts` / `users.locked_until` transactionally with `recordFailure`/`acquireLock`, or declare Redis authoritative with AOF persistence and key-loss alerting; document the choice.
- **Missing regression test:** integration test asserting lockout survives a Redis restart, or that the DB mirror is written on the Nth failure.

#### L-2 — LOW — Superseded reset tokens leave live encrypted outbox payloads

- **Feature/Rule:** F-64, F-71, `AGENTS.md §3.6`.
- **File path & line:** `backend/src/infrastructure/auth/prisma-account.repository.ts:159-200`.
- **Concrete loophole / failure vector:** Each reset request replaces `password_reset_token_hash` (`:159-166`) and inserts a new outbox row with `token_encrypted` (`:187-200`); old rows are never marked superseded. A delayed relay dispatch sends an email whose token no longer matches the stored digest (user-visible failure); the old ciphertext remains readable in the outbox/backups for the retention period.
- **Exact defensive remediation:** Bind outbox AAD to a token version/nonce and have the relay re-verify `password_reset_token_hash` before dispatch, or mark prior `AUTH_PASSWORD_RESET_REQUESTED` rows for the same aggregate as superseded in the same transaction.
- **Missing regression test:** "A second reset request invalidates the first token and the first outbox payload is not dispatched."

#### L-3 — LOW — Static local compromised-password dictionary

- **Feature/Rule:** SEC-03 (explicit MVP allowance), F-64.
- **File path & line:** `backend/src/infrastructure/auth/compromised-password-checker.ts:71-242`; `backend/src/modules/auth/auth.password-policy.ts:25`.
- **Assessment:** `assertPasswordPolicy` is invoked on both `activate` and `resetPassword`, enforcing ≥12 chars (`MIN_PASSWORD_LENGTH = 12`) and the local compromised check on both creation paths. The dictionary is a fixed local list; common-but-unlisted weak passwords pass. This is a documented MVP limitation, not a bypass of a stated control.
- **Exact defensive remediation:** Plug the `CompromisedPasswordChecker` port to a breach service (k-anonymity), keeping the local list as a floor. No code change required for MVP.
- **Missing regression test:** None required for MVP; existing coverage in `auth.password-policy.test.ts` and `auth.account.service.test.ts:140,448` asserts the checker is invoked.

---

### Area 2 — MFA & Pre-MFA Session Isolation (F-64 / F-65)

#### M-2 — MEDIUM — TOTP codes replayable within the ±1-step window

- **Feature/Rule:** F-65 §2.2, SEC-06, FR-224.
- **File path & line:** `backend/src/modules/auth/auth.totp.ts:34-35,202-214`; `backend/src/modules/auth/auth.service.ts:651-657`.
- **Evidence:** `auth.totp.ts:34-35` `TOTP_WINDOW_STEPS = 1`; `:202-214` loops offsets `-1..1` with `timingSafeEqualStrings` and returns on first match; `auth.service.ts:651-657` reads no used-counter state. Recovery codes are single-use via CAS (`prisma-mfa.repository.ts:119-157`), but TOTP codes have no equivalent.
- **Concrete loophole / failure vector:** A code observed via shoulder surfing, phishing proxy or client logs stays valid ~90 s and can be submitted again.
- **Exact defensive remediation:** Persist `users.mfa_last_totp_counter`; accept only a counter strictly greater than the stored value; update it atomically in the same conditional write that upgrades the session (`auth.service.ts:684-690`). Keep ±1 for skew but consume the counter on success.
- **Missing regression test:** `auth.totp.test.ts` / `auth.service.test.ts` — "the same valid TOTP code cannot verify two challenges on one account within one step."

#### M-3 — MEDIUM — `requireMfaVerified` never mounted; MFA enforcement is PEP-path-only

- **Feature/Rule:** F-65 §4, SEC-06, FR-048, FR-222.
- **File path & line:** `backend/src/modules/auth/auth.dependencies.ts:71`; `backend/src/app.ts:27-28`; `backend/src/modules/access-control/pep.policy.ts:47-50`.
- **Evidence:** `auth.dependencies.ts:71` exports `requireMfaVerified`, but `app.ts:27-28` mounts only `authRouter` then `policyEnforcementPoint`. `pep.policy.ts:47-50` `exemptPathPrefixes: ["/api/v1/auth"]`. The route docstring notes `createRequireMfaVerified` "stays available for the routes that do" — confirming it is a future guard, not a mounted one.
- **Concrete loophole / failure vector:** The only production MFA gate is PEP gate 3, which runs solely under `/api/v1` and skips `/api/v1/auth`. Any protected route mounted outside `/api/v1` (`/api/v2/...`, `/internal/...`, webhooks, file downloads) receives **no MFA check**. The integration test's `/protected` route (`auth.integration.test.ts:269`) relies on a "separate `createRequireMfaVerified` layer" (`...:1304-1305`) that is not wired in production.
- **Exact defensive remediation:** Mount `requireMfaVerified` on every route/session that grants full access (defense in depth), or make the PEP the sole gate but enforce it per protected router rather than by a global path prefix; add a startup check that no protected router is mounted outside the enforced prefix.
- **Missing regression test:** "A protected route mounted outside `/api/v1` still returns `MFA_CHALLENGE_REQUIRED` / `MFA_ENROLLMENT_REQUIRED` for a PRE_MFA session."

#### M-4 — MEDIUM — PRE_MFA sessions can reach non-MFA routes beyond enroll/verify

- **Feature/Rule:** F-65 §4, FR-221; spec: `PRE_MFA_SESSION` "can access **only** `/api/v1/auth/mfa/enroll` and `/api/v1/auth/mfa/verify`" (system design §4.1).
- **File path & line:** `backend/src/modules/auth/auth.routes.ts` (`/mfa/enroll`, `/mfa/verify`, `/logout`, `/session/heartbeat`, `/session/context` all use `requireSession` only); `backend/src/modules/auth/auth.service.ts:508-520`; `backend/src/app.ts:28`.
- **Concrete loophole / failure vector:** A PRE_MFA token **cannot** reach any PEP-protected route under `/api/v1` (gate 1 + gate 3 deny with `MFA_CHALLENGE_REQUIRED` / `MFA_ENROLLMENT_REQUIRED`) — that part is correct. But because `/api/v1/auth` is PEP-exempt and these routes use `requireSession` rather than `requireMfaVerified`, a PRE_MFA token **can** call `/session/context` to switch active role (potentially into a MANDATORY_MFA_ROLE) before verifying MFA, call `/session/heartbeat` to keep the TTL alive, call `/mfa/enroll` (enabling C-1), and call `/logout`. This exceeds the spec's "only enroll/verify" restriction.
- **Exact defensive remediation:** Add a router-level PRE_MFA allowlist permitting only `/mfa/enroll`, `/mfa/verify`, `/logout`, `/session/heartbeat`; require verified MFA for `/session/context`; reject active-role changes while `mfaVerified === false` in the service layer.
- **Missing regression test:** "A PRE_MFA session calling `/session/context` is denied; only enroll/verify/logout/heartbeat are reachable."

#### M-5 — MEDIUM — MFA-verify lockout keyed on userId enables remote DoS of MFA completion

- **Feature/Rule:** F-65 §2.2, SEC-06.
- **File path & line:** `backend/src/modules/auth/auth.service.ts` `verifyMfa` → `acquireVerificationSlot(userId, ...)`; `mfa:verify:` namespace in `redis-login-protection.store.ts`.
- **Concrete loophole / failure vector:** An attacker who knows or guesses a userId can submit five wrong TOTP codes and trigger the MFA verification cooldown for that account. The legitimate user is then blocked from completing MFA even with a correct code; recovery codes may not help if the verify endpoint is locked before the code is checked.
- **Exact defensive remediation:** Key verification slots on `(userId, req.ip)` plus a userId dimension with a much higher threshold; keep userId-only escalation after N distinct IPs; exempt a correct recovery-code path from the TOTP slot counter; return a generic response so the attacker cannot confirm lockout.
- **Missing regression test:** "Five wrong TOTP codes from one IP do not block a correct TOTP code from a different IP for the same user."

#### M-6 — MEDIUM — Session ID not rotated on MFA upgrade or role switch

- **Feature/Rule:** SEC-07, F-65 §15 ("session creation fenced on the verified credential").
- **File path & line:** `backend/src/modules/auth/auth.service.ts:684-693` (verifyMfa upgrade), `:779-812` (context switch); `backend/src/modules/auth/auth.controller.ts:198-203`; tests lock in same ID at `auth.service.test.ts:1322`, `auth.integration.test.ts:1177`.
- **Concrete loophole / failure vector:** Login generates a fresh `randomUUID()` (`auth.service.ts:382`) — login itself is fixation-safe. But MFA verification and role switching patch the **same** session id in both stores. A PRE_MFA session id that leaks (proxy logs, client logging, bearer reuse from the login body) becomes a fully verified session id the moment the victim completes the challenge on that session.
- **Exact defensive remediation:** On successful MFA verification (and ideally on privileged role switch), generate a new `randomUUID()`, write the new Redis key + PG row, revoke the old pair, and return the new cookie/JSON id; optional short grace window for in-flight requests.
- **Missing regression test:** "After `verifyMfa`, the pre-MFA session id is rejected and only the newly issued id resolves."

#### L-4 — LOW — MFA secrets/codes returned without `Cache-Control: no-store`

- **Feature/Rule:** FR-224.
- **File path & line:** `backend/src/modules/auth/auth.controller.ts:158-174`.
- **Concrete loophole / failure vector:** The one-time seed and ten recovery codes may be cached by proxies or browser disk cache; no `Cache-Control` / `Pragma` is set in the controller or `app.ts`.
- **Exact defensive remediation:** Set `Cache-Control: no-store, no-cache, must-revalidate` and `Pragma: no-cache` on all auth responses, especially `/mfa/enroll`, `/login`, `/password/reset`.
- **Missing regression test:** route test asserting `no-store` on `/mfa/enroll`.

#### Protections verified present in Area 2 (do not regress)

- TOTP seed encrypted at rest with AES-256-GCM via `PayloadCipher`, AAD `AUTH_MFA_TOTP|${userId}` (`prisma-mfa.repository.ts:20-22,94-108`) — a cross-account envelope copy fails to decrypt.
- Recovery codes stored only as SHA-256 digests (`auth.totp.ts:269-273`) and single-use via conditional JSONB compare-and-swap (`prisma-mfa.repository.ts:119-157`) — genuinely atomic; no read-then-write race.
- Timing-safe TOTP comparison (`auth.totp.ts:202-214`).
- Every login starts MFA-unverified (`auth.service.ts:409`); no persisted "verified session" reuse.
- MFA upgrade writes both stores with compensating revert on Redis failure (`auth.service.ts:883-927`).
- Cookie attributes `httpOnly`, `secure`, `sameSite: "lax"`, `path: "/"` (`auth.config.ts:11-16`).

---

### Area 3 — Session Lifecycle & Instant Revocation (F-65)

#### M-7 — MEDIUM — Revocation on deactivation / role / appointment / tenant changes is lazy, not immediate

- **Feature/Rule:** F-65, SEC-07, FR-227; system design §4.2 specifies immediate deletion of `user_sessions:{user_id}` / setting `tenant_status:{institution_id}=SUSPENDED`.
- **File path & line:** detection at `auth.service.ts:963-1001` (`assertRoleScopeStillValid`), `:1018-1058` (tenant/role revalidation), `:1150-1185` (cross-store check) — all invoked from `resolveSession`, i.e. on the **next request**. No write paths exist for the triggering events: only `users.updateMany` at `prisma-account.repository.ts:137,159,217`, `prisma-mfa.repository.ts:100,143`, `prisma-identity.repository.ts:101`.
- **Concrete loophole / failure vector:** There is no event-driven revoke-all except password reset (`prisma-account.repository.ts:213-248`). When an admin removes a role/appointment or suspends a tenant, existing sessions remain live in Redis until each is used; only that request triggers revocation. This meets AC-F65-02 ("next interactive request rejected") but not the architecture's immediate key deletion. No `user_sessions:{user_id}` secondary index set, no `tenant_status:{institution_id}` flag, and no epoch/version counter exist anywhere (`redis-session.store.ts:7` only defines `clario:session:`).
- **Exact defensive remediation:** Emit domain events on role/appointment removal, user deactivation and tenant suspension; have a worker call new `revokeAllSessions(userId)` / `revokeTenantSessions(institutionId)` repository operations in the same transaction or via the outbox; keep `resolveSession` revalidation as the failsafe.
- **Missing regression test:** "Removing a coordinator appointment revokes all of that user's sessions without waiting for a request," and "tenant suspension revokes all sessions for that institution."

#### L-5 — LOW — Heartbeat extends PRE_MFA sessions

- **Feature/Rule:** F-65 §4, SEC-07.
- **File path & line:** `backend/src/modules/auth/auth.routes.ts:52-57`; `backend/src/modules/auth/auth.service.ts:508-520`.
- **Concrete loophole / failure vector:** `heartbeat` calls `loadLiveSession` then `persistActivity`, never checks `mfaVerified`. A never-verified session can be kept alive by heartbeats up to the absolute lifetime (default 720 min, `env.ts:117`), widening the window for C-1.
- **Exact defensive remediation:** Use a short challenge-specific absolute deadline (e.g. 10 min) for `mfaVerified === false`; refuse heartbeat while unverified.
- **Missing regression test:** "Heartbeat on a PRE_MFA session does not extend its inactivity deadline beyond the challenge cap."

#### L-6 — LOW — `logout` overstates success on partial revocation

- **Feature/Rule:** F-65, SEC-07.
- **File path & line:** `backend/src/modules/auth/auth.service.ts:491-502`, `:1214-1239`.
- **Concrete loophole / failure vector:** `revokeSession` does two independent best-effort writes (DB `is_revoked` + Redis delete). If exactly one succeeds, `logout` still returns `200 { success: true }` while a stale key/row remains. The next request's cross-check (`:1169-1185`) fails closed, so this is not exploitable — but the response overstates what happened and defers cleanup.
- **Exact defensive remediation:** Return a distinct partial-failure status and enqueue a retry; keep the cross-check as the final safety net.
- **Missing regression test:** "When Redis delete fails but row revoke succeeds, logout returns a partial-failure status and a retry is scheduled."

#### Protections verified present in Area 3 (do not regress)

- Role-based inactivity timeouts `inactivityTimeoutMinutesFor` (`auth.config.ts:38-52,77-82`): 30 min PA/IA/PC, 60 min Supervisor/Examiner/Student; absolute 12 h (`env.ts:117-130`, `.env.example:16-23`). Enforced in `loadLiveSession` (`auth.service.ts:1150-1167`) with revocation on breach in both stores.
- Redis TTL synchronization: `ttlSeconds = max(1, min(absoluteRemaining, idleWindow))` (`auth.service.ts:1206-1212`), applied via `SET ... EX` (`redis-session.store.ts:77-84`); `persistActivity` (`:1197-1204`) touches PG `last_activity_at` (`prisma-session.repository.ts:125-130`) and refreshes the Redis TTL on every request.
- PEP gate 1 `evaluateSessionWindow` compares session and policy windows and fails closed.
- Immediate server-side revocation on **logout** (both stores, `revokeSession`), and on **password reset** for **all sessions in the same DB transaction** as the new hash (`prisma-account.repository.ts:213-248`) plus best-effort Redis cleanup after commit (`auth.account.service.ts:319-344`). No authenticated "password change" endpoint exists — only token reset.
- Effective revocation on deactivation / role / appointment / tenant changes via per-request revalidation (`auth.service.ts:963-1001,1018-1058`): deactivated accounts and suspended tenants are denied on the next request; datastore failures fail that request closed (503) without mass-logout.
- Credential fence: `SELECT ... FOR UPDATE` on `users` with `password_hash = fence.passwordHash` (`prisma-session.repository.ts:76-108`) closes the in-flight-login vs. password-reset race.
- Fail-closed session parsing in Redis (`redis-session.store.ts:13-46,64-75`); conflicting cookie + bearer credentials rejected (`auth.service.ts:1122-1131`); PG↔Redis state disagreement rejects (`auth.service.ts:1170-1179`).
- Cookie set/cleared via `res.cookie`/`res.clearCookie` (`auth.controller.ts:102-105,126-131`) with the secure attributes above; fresh `randomUUID()` on login.

---

### Area 4 — Five-Gate PEP & PostgreSQL RLS Bypass Vectors (F-66)

#### M-8 — MEDIUM — `req.params` empty at app-level PEP

- **Feature/Rule:** F-66 gate 4, BR-01, SEC-09, AC-F66-01.
- **File path & line:** `backend/src/app.ts:28` (`app.use(policyEnforcementPoint)`); `backend/src/modules/access-control/pep.middleware.ts:139` (`params: req.params`); `backend/src/modules/access-control/pep.policy.ts:177-212` (`collectTargetInstitutionIds`, `fromRecord` at `:194-209`, literal `/institutions/{uuid}` shape at `:185-192`).
- **Concrete loophole / failure vector:** At root-level `app.use`, Express has not matched a route, so `req.params` is `{}` and `fromRecord` is a no-op. Routes addressing a tenant via a differently named param (e.g. `/tenants/:tenantId/...`) or nested body objects are not caught by gate 4. The docstring at `pep.policy.ts:170-175` claims route params are collected — inaccurate at this mount point. Forced RLS still confines row access, so this is a defense-in-depth gap: the documented early denial is lost and failures surface later as empty results or RLS errors.
- **Exact defensive remediation:** Mount the PEP per-router after param parsing, or derive tenant ids from `req.route.path` + `req.params` at router level; recursively scan nested body/query; fix the misleading docstring.
- **Missing regression test:** "A tenant id in a nonstandard param is caught by gate 4 before the handler runs."

#### M-9 — MEDIUM — BR-25 confidentiality uses whole-path substring matching

- **Feature/Rule:** F-66 gate 4b, BR-25, SEC-14, SEC-15.
- **File path & line:** `backend/src/modules/access-control/pep.policy.ts:51-63` (`confidentialPathSegments`), `:100-106` (`matchesSegmentSubstrings`), `:145` (confidential), `:150` (billing).
- **Evidence (verbatim):** `:100-106` — `const lowered = path.toLowerCase(); return needles.some((needle) => lowered.includes(needle));`
- **Concrete loophole / failure vector:** Despite the docstring saying needles are "matched against each path segment," `includes` runs on the whole path. False positives (`/api/v1/upgrade` contains "grade") and, more importantly, **false negatives**: any route serving grades/marks/reviews/scorecards whose path lacks all twelve needles is not classified confidential, so an IA/PA passes gate 4b and reaches the data. Classification is a naming convention, not a resource property.
- **Exact defensive remediation:** Attach explicit confidentiality metadata to each route (decorator/policy map) and have gate 4b read it; default unclassified academic routes to confidential (fail closed). If the substring helper is retained, switch to `segmentsOf(path).some(...)`.
- **Missing regression test:** "A route serving grades at a path with no confidential needle is denied for `INSTITUTIONAL_ADMIN` and `PLATFORM_ADMIN`."

#### M-10 — MEDIUM — Dual-role PA/IA can bypass the unconditional BR-25 block by switching active role

- **Feature/Rule:** BR-25, F-66 gate 2/4b, SEC-14.
- **File path & line:** `backend/src/modules/access-control/pep.policy.ts:433-449` (`evaluateConfidentiality` keys on `context.activeRole` and `CONFIDENTIALITY_BLOCKED_ADMIN_ROLES`); `backend/src/modules/auth/auth.service.ts` (`updateSessionContext` permits switching to any assigned role); `pep.policy.ts:256-286` (header must equal the session's active role, but that is user-selectable).
- **Concrete loophole / failure vector:** BR-25 requires PA/IA to be blocked unconditionally, even with dual roles. The implementation blocks only the currently active role. A PA or IA who also holds a non-blocked role (e.g. PC / Supervisor) can switch `activeRole` via `/session/context` before accessing confidential academic paths; gate 4b then sees a non-blocked role and allows access. This is amplified by M-4 (PRE_MFA can call `/session/context`).
- **Exact defensive remediation:** In `evaluateConfidentiality`, inspect the **full assigned-role set** (`context.assignedRoles`) rather than only `activeRole`; if any role intersects `CONFIDENTIALITY_BLOCKED_ADMIN_ROLES`, deny confidential paths. Independently, forbid a PA/IA account from selecting a non-admin active role for BR-25 purposes, or enforce BR-25 at the resource layer too.
- **Missing regression test:** "A `PLATFORM_ADMIN` + `PROJECT_COORDINATOR` dual-role account is denied on a confidential academic path regardless of active role."

#### L-7 — LOW — `transactional_outbox_events` outside forced RLS

- **Feature/Rule:** BR-01, SEC-09, `AGENTS.md §3.6`.
- **File path & line:** `docs/clario_mvp_schema.sql:1541-1552` (`tenant_tables` array of **33** tables, excluding `transactional_outbox_events` created at `:1231`); `backend/src/infrastructure/auth/prisma-account.repository.ts:187-200` (outbox written on the plain client with `institution_id: input.institutionId`).
- **Concrete loophole / failure vector:** The current value comes from the authenticated account (`auth.account.service.ts:234-243`), so it is not attacker-controlled today. But any future code writing this table with a user-supplied `institution_id` on the plain client would bypass tenant isolation entirely.
- **Exact defensive remediation:** Either add `transactional_outbox_events` to the forced-RLS list with a relay-specific cross-tenant role/GUC flag, or document it as deliberately unscoped and enforce institution binding in the repository with a checked precondition.
- **Missing regression test:** "An outbox event cannot be created with an `institution_id` different from the authenticated account's institution."

#### Gate order conformance (M-0 / informational — no finding)

| # | Code (actual, `pep.middleware.ts:109-158`) | Spec (F-66) | Verdict |
|---|---|---|---|
| 1 | Session validation (`assertSession`, `evaluateSessionWindow`) | Session | Matches; code adds a session-window sub-gate |
| 2 | Active role (`evaluateActiveRole`) | Active Role | Matches |
| 3 | MFA (`evaluateMfaState`) | MFA | Matches |
| 4 | Tenant/scope (`evaluateTenantScope`, `evaluateConfidentiality`) | Tenant/Scope | Matches; confidentiality is an added sub-gate |
| 5 | Subscription (`evaluateSubscription`) | Subscription | Matches |

No ordering deviation. Every `PepDenialError` is emitted to the security-event sink before the RFC 9457 handler (`pep.middleware.ts:159-168`); session errors are normalized to `UNAUTHORIZED_SESSION` on protected routes (`:38-51`). Suggested (non-blocking) test: a request failing multiple gates reports the earliest gate tag.

#### Header spoofing / ownership conformance (informational — no direct finding)

- `pep.policy.ts:256-286` — `X-Clario-Active-Role` must equal the persisted **session** role; mandatory for multi-role accounts.
- `pep.policy.ts:381-401` — `X-Clario-Coordinator-Appointment-Id` must be in the session's appointment list.
- `auth.service.ts:1018-1058` — `assertRoleScopeStillValid` reloads assignments/appointments through `withInstitutionScopeTransaction` (GUC-bound to the session's `institution_id`).

No direct spoofing found: headers cannot select a role/appointment the session does not own, and ownership is re-verified in the active tenant on every request. Residual risk is the user-controlled role selection itself (M-10) and header omission for single-role accounts (by design). Suggested test: "a forged `X-Clario-Coordinator-Appointment-Id` for another user's appointment in the same tenant is denied."

#### Protections verified present in Area 4 (do not regress)

- Correct five-gate order plus two sub-gates, with per-gate security-event logging (`pep.middleware.ts:109-168`).
- `isPlatformAdminPath` uses per-segment exact matching via `segmentsOf`, not substring.
- `buildTenantContext` validated by `TenantContextSchema` (`tenant-transaction.ts`); coordinator context requires an appointment; GUC-binding functions reject missing values.
- **`SET LOCAL app.current_institution_id` in every tenant transaction:** `applyTenantContext` uses `set_config('app.current_institution_id', ..., true)`, `set_config('app.is_platform_admin_context', ..., true)`, plus active-role/appointment GUCs, then `SET LOCAL ROLE clario_app_role` (`tenant-transaction.ts:128-149`); pre-auth institution-scoped reads do the same (`:237-250`).
- **No pooled-connection leak:** `set_config(..., true)` / `SET LOCAL` are transaction-scoped; Prisma `$extends` `withTransaction` pins one connection per callback; GUCs and role revert on commit/rollback even on error. Context is validated **before** a connection is acquired (`:161-187`). `APP_POLICY_ROLE` is interpolated via `$executeRawUnsafe` but is a module constant, not user input (`:146-148`).
- `withRequestTenantTransaction` fails closed when `req.tenantContext` is absent (`pep.middleware.ts:182-195`).
- Forced RLS on all 33 listed tenant tables with one `tenant_isolation_policy` using `current_app_institution_id()` (`docs/clario_mvp_schema.sql:1538-1565`); `users`, `user_sessions` and the outbox table are deliberately outside that list and addressed by opaque ids/token digests (per `AGENTS.md §3.1`).
- Subscription gate blocks writes for `EXPIRED`/`PENDING_PAYMENT`/`CANCELLED`, preserves reads and IA billing/export routes, exempts Platform Admin (`pep.policy.ts:489-523`). Currently inert because login writes `subscriptionStatus: null` (`auth.service.ts:400-402`) pending F-70 — expected, not a bypass.
- Request IDs constrained to `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` (`backend/src/utils/request.id.ts:3-12`) — no log injection.

---

## 4. Sign-Off Checklist for Slice 2 Readiness

Slice 2 (any protected academic feature) may proceed **only** when every blocker below is closed and its regression test is green. Items are ordered by severity.

### 4.1 Blockers — must be closed before Slice 2

- [x] **C-1:** ~~Account-level MFA-confirmation state added (`mfa_verified_at` / `mfa_confirmed`) with migration + `docs/clario_mvp_schema.sql` sync + `db:generate` + count update (`AGENTS.md §7`).~~ **Closed by decision (OpenSpec `close-slice1-audit-blockers`, design D1): the service-level `mfaEnrolled` fence is stricter than the confirmation-state design — enrollment is refused as soon as a seed exists, so a confirmation column would be dead schema. The `mfa_confirmed_at` column + migration is deferred to FR-223 (IA-assisted recovery), where a real confirmation-state transition exists. Residual gap: no self-service re-enrollment until FR-223 ships.**
- [x] **C-1:** `enrollMfa` rejects re-enrollment of an enrolled account; `prisma-mfa.repository.ts` write fenced on `mfa_enrolled = false` (conditional `updateMany`, so a concurrent writer matches zero rows); dedicated re-enrollment flow deferred to FR-223 (requires current factor + password there).
- [x] **C-1:** Flawed test at `auth.service.test.ts:1248-1261` rewritten; fresh-login and concurrency tests pass (`auth.service.test.ts` — "refuses to re-enroll an account that is already enrolled", "lets exactly one of two concurrent enrollments win the fenced write").
- [x] **H-1:** Dispatch rate limiter wired on `/activate`, `/password/forgot`, `/password/reset`, disjoint from login keys; generic responses preserved; test passes. **Closed (OpenSpec `close-slice1-audit-blockers`, design D2): `acquireDispatchSlot` sliding-window counters under `clario:dispatch:{ip,id,global}` (Lua, atomic), thresholds `LOGIN_DISPATCH_WINDOW_MINUTES`/`LOGIN_DISPATCH_MAX_PER_WINDOW(_GLOBAL)`, checked before any DB/outbox write; suppression is silent for forgot (202, zero outbox rows) and generic-error for activate/reset. Tests: `auth.account.service.test.ts` (4 dispatch tests) + `auth.integration.test.ts` "RedisLoginProtectionStore dispatch window (H-1)" (4 tests incl. key-disjointness).**
- [x] **M-10:** BR-25 confidentiality decision checks the full `assignedRoles` set; dual-role role-switch test passes. **Closed (design D5): `evaluateConfidentiality` now denies when *any* assigned role ∈ `CONFIDENTIALITY_BLOCKED_ADMIN_ROLES` (union, not `activeRole`), and `updateSessionContext` refuses an admin→non-admin active-role switch (`OUT_OF_ASSIGNMENT_SCOPE`) so no non-admin context is minted for admin-holding accounts; admin→admin and non-admin dual-role switches (AC-F14-01) stay allowed. Tests: `pep.policy.test.ts` "keys BR-25 on the full assigned-role set…" (PA+Coordinator dual-role denied on confidential and unclassified paths under either active role; non-admin dual-role allowed) + `auth.service.test.ts` "refuses an admin→non-admin role switch (BR-25, M-10)".**
- [x] **M-9:** Confidentiality classification replaced with explicit route metadata (fail-closed) or per-segment matching; unclassified-grade-route test passes. **Closed (design D4): `routeClassificationRules` ordered prefix table (`{id}` = one segment) consulted by `classifyRouteConfidentiality`; gate 4b allows only an explicit `non_confidential` classification — `confidential` AND `unclassified` deny IA/PA. Tests: `pep.policy.test.ts` "denies admin contexts on unclassified routes…" (marks + `/api/v1/notifications`, IA and PA, classifier three-way assertions).**
- [x] **M-3:** MFA guard mounted on all full-access routes (or PEP enforced per protected router); outside-`/api/v1` test passes. **Closed (design D3): `mfaRouteGuard` mounted in `app.ts` between `/health` and the auth router, PRE_MFA allowlist = login/activate/password-forgot/reset/mfa-enroll/verify/logout/heartbeat; `assertMfaSatisfied` now returns `MFA_ENROLLMENT_REQUIRED` per REST contract §1.3. Tests: `auth.integration.test.ts` "challenges a PRE_MFA session on protected routes outside the PEP (M-3)" + BR-03 `/protected` 403 evidence test.**

### 4.2 Required before Slice 2 — Medium hardening

- [ ] **M-1:** `TRUST_PROXY_HOPS` pinned to exact value, XFF stripped at edge, `req.ip` validated, non-dev startup assertion added.
- [ ] **M-2:** TOTP counter consumed atomically; replay test passes.
- [ ] **M-4:** PRE_MFA route allowlist enforced; `/session/context` blocked while unverified; reachability test passes.
- [ ] **M-5:** MFA-verify lockout keyed on (userId, IP) with recovery-code exemption; cross-IP test passes.
- [ ] **M-6:** Session ID rotated on MFA upgrade (and privileged role switch); old id rejected test passes.
- [ ] **M-7:** Event-driven `revokeAllSessions` / `revokeTenantSessions` for deactivation, role/appointment revocation and tenant suspension; no-wait revocation tests pass.
- [ ] **M-8:** PEP tenant-param collection fixed (per-router mount or route-path derivation); nonstandard-param test passes.

### 4.3 Recommended during Slice 2 — Low / durability

- [ ] **L-1:** Lockout durability decision implemented and documented (DB mirror or Redis AOF + alerting).
- [ ] **L-2:** Superseded reset-token outbox payloads neutralized (AAD version or dispatch-time hash re-check).
- [ ] **L-3:** Breach-service integration scheduled (MVP local list acknowledged).
- [ ] **L-4:** `Cache-Control: no-store` on all auth responses.
- [ ] **L-5:** Short PRE_MFA challenge deadline; heartbeat refused while unverified.
- [ ] **L-6:** Partial-revocation status + retry on logout.
- [ ] **L-7:** Outbox RLS decision implemented/documented with institution-binding precondition test.

### 4.4 Continuous invariants — re-verify at every Slice 2 gate

- [ ] Full CI sequence green per `AGENTS.md §5` (shared build → typecheck → lint → builds → tests), including Docker-backed `auth.integration.test.ts` and `tenant-isolation.test.ts`.
- [ ] `tenant-isolation.test.ts` still reports exactly 44 tables / 90 indexes / 7 triggers and "No difference detected" (re-baseline if C-1's migration legitimately changes counts).
- [ ] `SET LOCAL` GUC binding and forced RLS remain intact on every tenant transaction; no direct/superuser tenant-table access introduced.
- [ ] No new protected route mounted outside the PEP-enforced prefix without the MFA guard.
- [ ] All new academic routes classified for BR-25 confidentiality via explicit metadata (fail closed).
- [ ] All new external side effects routed through the transactional outbox with idempotent, retry-safe workers (`AGENTS.md §3.6`).
- [ ] UTC persistence + Africa/Lagos evaluation (`BR-NEW-01`) and integer-kobo money (`AGENTS.md §3.3`) upheld in any new auth-adjacent code.

---

## 5. Audit Limitations

- This was a **static** review; no live exploitation, fuzzing, or dependency/CVE scan was performed.
- Several sub-agent reads were truncated; line anchors are within ±5 lines of the true location, but all quoted code is verbatim from the reviewed source.
- F-70 (subscription enforcement) is not yet implemented, so the subscription gate is currently inert by design; it was assessed for structure, not runtime effect.
- The audit covers Slice 1 auth/access-control only. Client-side session handling, the outbox relay worker, and infrastructure (TLS, proxy, Redis/Postgres hardening) were out of scope and should be reviewed before production sign-off.
