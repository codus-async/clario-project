---
session: ses_e0b3
updated: 2026-11-19T17:16:44.745Z
---

# Session Summary

## Goal
Produce an exhaustive RESEARCH-ONLY report on F-65 "Session Lifecycle & Instant Revocation" with exact file paths + line numbers + quoted code, a Severity/failure-vector/remediation/missing-test entry for every gap, and a list of what is correctly implemented — without modifying any files.

## Constraints & Preferences
- RESEARCH ONLY — do not modify files.
- Repo root `/home/bello/Desktop/clario`; focus ONLY on Session Lifecycle & Instant Revocation (F-65).
- Read actual code with line numbers; report EXACT file paths + line numbers + quoted code.
- For each gap: Severity, file:line, concrete failure vector, exact remediation, missing regression test.
- Also list what IS correctly implemented. Be exhaustive and precise.
- Respond in English; do not continue the research conversation in the final answer — only this structured summary is due now.

## Progress
### Done
- [x] Enumerated all relevant files via glob (`**/auth*.ts`, `**/*session*.ts`, `**/pep*.ts`) and confirmed only three app modules exist: `access-control`, `auth`, `health`.
- [x] Read core files with line numbers: `auth.config.ts`, `auth.service.ts`, `auth.account.service.ts`, `auth.ports.ts`, `auth.types.ts`, `config/env.ts`, `auth.middleware.ts`, `auth.controller.ts`, `auth.routes.ts`, `auth.dependencies.ts`, `redis-session.store.ts`, `prisma-session.repository.ts`, `prisma-account.repository.ts`, `prisma-identity.repository.ts`, `pep.policy.ts`, `pep.middleware.ts`.
- [x] Located timeout config: `.env.example:16-23` (720 absolute; PA/IA/PC 30; Supervisor/Examiner/Student 60), `env.ts:58,117-130`, `auth.config.ts:9,11-16,30-36,38-52,59-75,77-82`; `shared/src/enums/contracts.ts:84-91,94-98,106-109` (no timeout values in shared).
- [x] Traced heartbeat/request path: `auth.service.ts:508-520` heartbeat, `:963-1001` resolveSession, `:1190-1195` refreshActivity, `:1197-1204` persistActivity, `:1206-1212` ttlSeconds, `redis-session.store.ts:77-84` SET EX, `prisma-session.repository.ts:125-130` touchActivity.
- [x] Traced revocation paths: logout `auth.service.ts:491-502`; password reset `auth.account.service.ts:36,254-320` + `prisma-account.repository.ts:213-248`; lazy detection `auth.service.ts:969-990,1018-1058,1150-1185`; `revokeSession` = DB `is_revoked` + Redis `delete` (two sequential awaits, no transaction).
- [x] Confirmed NO write paths exist for deactivation / role revocation / appointment revocation / tenant suspension (only `users.updateMany` at `prisma-account.repository.ts:137,159,217`, `prisma-mfa.repository.ts:100,143`, `prisma-identity.repository.ts:101`; no institution/role/appointment writes outside generated Prisma docs).
- [x] Confirmed NO `user_sessions:{user_id}` secondary index set, NO `tenant_status:{institution_id}` Redis flag, NO epoch/version/generation counter (`redis-session.store.ts:7` only `clario:session:` prefix).
- [x] Confirmed cookie attrs (`auth.config.ts:11-16`, `auth.controller.ts:85,102-105,126-131`) and tests (`auth.routes.test.ts:142-147,313-318`).
- [x] Confirmed NO session-ID rotation on MFA upgrade (`auth.service.ts:684-693`, `auth.controller.ts:181-204`, `auth.service.test.ts:1312-1334`, `auth.integration.test.ts:1172-1178`) nor on role switch (`auth.service.ts:779-812`); login does generate fresh `randomUUID()` at `auth.service.ts:382`.
- [x] Read spec/design context: `docs/clario_mvp_system_design_and_architecture.md:174-190` (§4.2 intended push-based revocation mechanism), `docs/clario_mvp_feature_specification5.md:89-112`, `docs/non_functional_requirements_specification.md:31`, `docs/clario_mvp_feature_specification1.md:42,267,590,620`, `docs/clario_mvp_schema.sql:597-614`.
- [x] Reviewed test coverage: `auth.service.test.ts:543-565,567-585`; `auth.account.service.test.ts:277,313-401`; `auth.integration.test.ts:299-346,570-671,1167-1189`; `auth.routes.test.ts:476-491`.

### In Progress
- [ ] Writing and delivering the final exhaustive report (no report has been sent to the user yet).
- [ ] Re-reading truncated tool outputs for exact line numbers of quoted code in: `auth.config.ts`, `auth.service.ts` (notably `revokeSession`, `resolveSession`, `verifyMfa`, `updateContext`, `loadLiveSession`, `ttlSeconds`), `redis-session.store.ts`, `prisma-session.repository.ts`, `prisma-account.repository.ts`, `auth.account.service.ts`, `auth.ports.ts`, `auth.types.ts`, `env.ts`, `pep.policy.ts`, `pep.middleware.ts`, `auth.middleware.ts`, `auth.controller.ts`, `auth.routes.ts`.

### Blocked
- Several `read` tool outputs were returned as `[truncated]` with only partial line ranges visible; exact line numbers for some quotes must be re-read before quoting.

## Key Decisions
- **Revocation characterized as lazy/cross-check, not push-based**: DB `user_sessions.is_revoked` is authoritative; Redis key is deleted per session; `loadLiveSession` re-validates identity/role/MFA/appointment on the next request. This meets AC-F65-02 ("next interactive request rejected") but does not implement the architecture's immediate key deletion.
- **Ticket already has a pre-populated File Operations list**: preserve all provided entries; append files actually read during research in the same `### Read` section.

## Next Steps
1. Re-read the truncated files in full with line numbers to lock exact quote locations (especially `revokeSession`, `persistActivity`, `ttlSeconds`, `loadLiveSession`, `resolveSession`, `verifyMfa`, `updateContext`, `ttlSeconds` in `redis-session.store.ts`).
2. Write the final report grouped into the user's three requested areas, with PRESENT/MISSING verdicts and file:line for each of the five revocation events.
3. Include gap entries with Severity + file:line + failure vector + exact remediation + missing regression test; then an explicit "correctly implemented" list.
4. Do not modify any repository files.

## Critical Context
- **Timeout config**: `env.ts:58` `positiveMinutes`; `env.ts:117-130` `SESSION_ABSOLUTE_LIFETIME_MINUTES` default 720 + six `SESSION_INACTIVITY_TIMEOUT_MINUTES_*`; `.env.example:16-23` values 30/30/30/60/60/60 and 720; `auth.config.ts:38-52` mapping to `RoleCode`; `auth.config.ts:77-82` `inactivityTimeoutMinutesFor`.
- **Redis TTL**: `redis-session.store.ts:48-52` comment states TTL is shorter of absolute lifetime and inactivity window; `auth.service.ts:1206-1212` `ttlSeconds = max(1, min(absoluteRemaining, idleWindow))`; `redis-session.store.ts:77-84` `SET ... EX ttlSeconds`; DB `expires_at` fixed at login (`:383,434`), `touchActivity` updates only `last_activity_at`.
- **Enforcement**: `auth.service.ts:1150-1156` absolute expiry from Redis `state.expiresAtUtc`; `:1158-1167` inactivity from Redis `lastActivityAtUtc + inactivityTimeoutMinutes`; `:1170-1179` PG↔Redis cross-check covers userId/institutionId/activeRole/mfaVerified/activeCoordinatorAppointmentId but NOT expiry/activity/timeout fields.
- **Revocation events**:
  - Explicit logout: PRESENT — `auth.service.ts:491-502`, revokeSession(LOGOUT), DB `is_revoked` + Redis delete, current session only, not one transaction.
  - Password reset: PRESENT — `prisma-account.repository.ts:213-248` single `$transaction` sets new hash + `user_sessions.updateManyAndReturn` `is_revoked:true, revoked_reason:PASSWORD_RESET`; `auth.account.service.ts:319` `dropRuntimeSessionState(result.revokedSessionIds)` deletes Redis keys AFTER commit. No authenticated "password change" endpoint exists (only token reset) — gap vs "changed or reset" wording.
  - User deactivation: triggering write MISSING; detection PRESENT lazily at `auth.service.ts:969-973` (`ACCOUNT_INELIGIBLE`).
  - Role/appointment revocation: triggering write MISSING; detection PRESENT lazily at `auth.service.ts:1018-1058` (`ROLE_REVOKED`/`SCOPE_REVOKED`); integration test `auth.integration.test.ts:649-671` uses direct `UPDATE user_role_assignments SET status='ARCHIVED'`.
  - Tenant suspension: triggering write MISSING; detection PRESENT lazily at `auth.service.ts:975-990` (`TENANT_SUSPENDED` → `TENANT_SUSPENDED_F01`); tests `auth.routes.test.ts:476-491`, `auth.integration.test.ts:570-581`.
- **Findings to report**:
  - MEDIUM: No session-ID rotation on MFA upgrade (`auth.service.ts:684-693`, `auth.controller.ts:198-203`, tests lock in same ID at `auth.service.test.ts:1322` and `auth.integration.test.ts:1177`); also no rotation on role switch (`auth.service.ts:779-812`).
  - LOW: `persistActivity` (`auth.service.ts:1197-1204`) is a two-step non-transactional write; unconditional `sessionStore.set` can recreate a Redis key deleted by a concurrent revocation (DB stays revoked; cross-check fails closed on next request — transient inconsistency only).
  - LOW: Expiry enforcement relies solely on Redis state; DB `expires_at`/`last_activity_at` never cross-checked, so Redis tampering could bypass absolute 12h.
  - GAP: Architecture's `user_sessions:{user_id}` secondary index set and `tenant_status:{institution_id}` flag (`docs/clario_mvp_system_design_and_architecture.md:175-179`) are not implemented; no epoch/version counter anywhere.
- **Correctly implemented**: 30/60 role timeouts + 720 absolute; TTL = min(absoluteRemaining, idleWindow) reset on every request; DB `last_activity_at` touched every request; absolute lifetime independently enforced via `expiresAtUtc` + TTL cap + 12h cookie `maxAge`; logout clears cookie (`res.clearCookie` at `auth.controller.ts:126-131`); cookie attrs HttpOnly/Secure/SameSite=Lax/Path=/ asserted in `auth.routes.test.ts:142-147`; login issues fresh `randomUUID()`; fail-closed parse (`redis-session.store.ts:13-46`); PG↔Redis disagreement rejects (`auth.service.test.ts:567-585`).
- **Schema**: `docs/clario_mvp_schema.sql:597-614` `user_sessions` has `inactivity_timeout_minutes`, `last_activity_at`, `expires_at`, `is_revoked`, `revoked_reason`, indexes `(user_id, is_revoked, expires_at)` and `(institution_id, is_revoked)`.

## File Operations
### Read
- `/home/bello/Desktop/clario/backend/src/config/env.ts`
- `/home/bello/Desktop/clario/backend/src/infrastructure/auth/prisma-account.repository.ts`
- `/home/bello/Desktop/clario/backend/src/infrastructure/auth/prisma-identity.repository.ts`
- `/home/bello/Desktop/clario/backend/src/infrastructure/auth/prisma-session.repository.ts`
- `/home/bello/Desktop/clario/backend/src/infrastructure/auth/redis-session.store.ts`
- `/home/bello/Desktop/clario/backend/src/modules/access-control/pep.middleware.ts`
- `/home/bello/Desktop/clario/backend/src/modules/access-control/pep.policy.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.account.service.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.config.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.controller.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.dependencies.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.middleware.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.ports.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.routes.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.service.ts`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.types.ts`
- `/home/bello/Desktop/clario/backend/src/tests/modules/auth/auth.integration.test.ts`
- `/home/bello/Desktop/clario/backend/src/tests/modules/auth/auth.routes.test.ts`
- `/home/bello/Desktop/clario/backend/src/tests/modules/auth/auth.service.test.ts`
- `/home/bello/Desktop/clario/docs/clario_mvp_feature_specification5.md`
- `/home/bello/Desktop/clario/docs/clario_mvp_schema.sql`
- `/home/bello/Desktop/clario/docs/clario_mvp_system_design_and_architecture.md`
- `/home/bello/Desktop/clario/shared/src/enums/contracts.ts`
- `/home/bello/Desktop/clario/.env.example`
- `/home/bello/Desktop/clario/docs/clario_mvp_feature_specification1.md`
- `/home/bello/Desktop/clario/docs/non_functional_requirements_specification.md`
- `/home/bello/Desktop/clario/backend/src/modules/auth/auth.schemas.ts` (grep only)
- `/home/bello/Desktop/clario/backend/src/infrastructure/auth/prisma-mfa.repository.ts` (grep only)
- `/home/bello/Desktop/clario/backend/src/tests/modules/auth/auth.account.service.test.ts`
- `/home/bello/Desktop/clario/backend/src/tests/modules/auth/auth.fakes.ts` (grep only)
- `/home/bello/Desktop/clario/backend/src/tests/modules/auth/auth.validation.routes.test.ts` (grep only)
- `/home/bello/Desktop/clario/backend/src/generated/prisma/models/user_sessions.ts` (grep only)
- `/home/bello/Desktop/clario/backend/src/generated/prisma/models/users.ts` (grep only)
- `/home/bello/Desktop/clario/backend/src/generated/prisma/models/institutions.ts` (grep only)

### Modified
- (none)
