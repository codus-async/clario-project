## Why

The Slice 1 security audit (`docs/audits/slice1-security-audit.md` §4.1) records five open blockers — C-1, H-1, M-3, M-9, M-10 — that gate Slice 2 readiness, plus one flawed regression test (`auth.service.test.ts:1248-1261`). This change closes exactly those blockers and serves as the first end-to-end pilot of the opsx loop (propose → apply → verify → sync → archive).

## What Changes

- **C-1 (minimal, per approved decision):** keep the existing service-level `mfaEnrolled` fence in `enrollMfa` (already stricter than the audit's confirmation-state design); rewrite the flawed test; add fresh-login and concurrent-enrollment regression tests; amend the audit §4.1 C-1 checkboxes to record closure and the deferred `mfa_confirmed_at` column (re-enrollment flow belongs to FR-223 IA-assisted recovery).
- **H-1:** dispatch rate limiter wired on `/activate`, `/password/forgot`, `/password/reset` — key namespace disjoint from login protection, acquired before any DB/outbox write, generic responses preserved.
- **M-3:** mount `requireMfaVerified` (defined at `auth.dependencies.ts:71`, never mounted) with the minimal PRE_MFA allowlist so enroll/verify/logout/heartbeat stay reachable.
- **M-9:** replace whole-path `includes()` confidentiality classification with explicit route metadata or per-segment matching, fail-closed.
- **M-10:** BR-25 confidentiality decision checks the full `assignedRoles` set, not just `activeRole`; close the admin→non-admin role-switch bypass.

## Capabilities

### New Capabilities

(none — all work lands under existing indexed capabilities)

### Modified Capabilities

- `auth`: FR-224 — re-enrollment fence scenario; FR-221 — dispatch-endpoint rate-limit scope (activate/forgot/reset)
- `roles`: FR-048 — MFA guard coverage for routes outside `/api/v1`
- `access-control`: FR-230 — fail-closed confidentiality classification and full-`assignedRoles` BR-25 check

## Non-goals

- §4.2 medium hardening (M-1…M-8) and §4.3 low items — separate follow-up change
- FR-223 IA-assisted MFA recovery / self-service re-enrollment flow
- Minting new FR IDs or editing `/docs` baselines beyond the audit §4.1 checkbox amendment
- Schema/migration changes (the `mfa_confirmed_at` column is explicitly deferred)
- Client-side work; API contract changes

## Impact

- **Code:** `backend/src/modules/auth/{auth.service,auth.account.service,auth.dependencies}.ts`, `backend/src/app.ts`, `backend/src/modules/access-control/pep.policy.ts`, plus their tests under `backend/src/tests/`
- **Baselines extended (cited, not edited):** `docs/consolidated_functional_requirements.md` (FR-048, FR-221, FR-222, FR-224, FR-230), `docs/consolidated_acceptance_criteria.md` (AC-F14-03, AC-F64-02, AC-F64-03, AC-F66-01, AC-F66-02), `docs/clario_mvp_business_rules_and_end_to_end_workflows.md` (BR-25), `docs/audits/slice1-security-audit.md` §4.1
- **No changes to:** database schema, REST contract, dependencies, or client
