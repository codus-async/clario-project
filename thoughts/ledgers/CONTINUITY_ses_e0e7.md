---
session: ses_e0e7
updated: 2026-11-19T06:26:35.112Z
---

# Session Summary

## Goal
Implement F-65 multi-factor authentication for the Clario backend auth module (TOTP enroll/verify + session context switch) end-to-end — ports, service, schemas, controller, routes, Prisma adapters, DI wiring — and prove it with a passing test suite.

## Constraints & Preferences
- Follow existing module layering: ports (`auth.ports.ts`) → types (`auth.types.ts`) → Zod schemas (`auth.schemas.ts`) → service (`auth.service.ts`) → controller → routes; adapters in `backend/src/infrastructure/auth/`.
- Strict compile-time DTO parity between request schemas and shared-contracts DTOs (`MfaVerifyRequestDto`, `SwitchActiveContextRequestDto`) using the pre-existing `Assert`/`SameKeys` helpers (must NOT redeclare them — duplicate identifier error).
- Session state exists in two copies (Redis runtime state + `user_sessions` row) and `loadLiveSession` cross-checks them; every context change must land together or fail closed / compensate.
- Error conventions: `AppError` + `ERROR_CODES`; helper constructors `fieldError`, `authenticationFailed`, `lockedOut`, `sessionRevoked`, `scopeDenied`, and new `invalidMfaCode` (400 VALIDATION_ERROR with `totpCode` field — never 401).
- Every route validates body with strict Zod schema via `createBodyValidator` before controller; MFA routes sit behind `requireSession` only (never `createRequireMfaVerified`).
- Reuse existing test fakes (`createFakeAuthFixture`, `seedSessionState`, `seedRoles`, `coordinatorScope`, `seedCoordinatorScopes`) rather than new infrastructure; service tests normally `await fixture.service.login(LOGIN_PAYLOAD)` to create a consistent row+state pair.
- Typecheck command: `pnpm --filter backend typecheck` (rebuilds shared first) or `cd backend && npx tsc --noEmit` (tsconfig includes `src/**/*.ts`, i.e. tests). `zsh` requires quotes around `--include="*.ts"` globs.
- Avoid `sed -i` (prefer Edit tool); avoid V8 snapshots (180s build, no test value); SQL migrations need no regeneration (F-64 columns already exist).

## Progress
### Done
- [x] `auth.ports.ts`: added `SessionContextPatch` interface and `SessionRepository.updateContext(sessionId, patch): Promise<boolean>`; added `MfaEnrollmentState`, `EnrollMfaInput`, `MfaRepository` (`findEnrollment`, `enroll`, `consumeRecoveryCode`, `countRecoveryCodes`). File is 386 lines.
- [x] `auth.types.ts`: added `MfaEnrollResult`, `MfaVerifyInput`, `MfaVerifyResult`, `SessionContextInput`, `SessionContextResult` (after `SessionCredential`).
- [x] `auth.schemas.ts`: imports `MfaVerifyRequestDto`, `SwitchActiveContextRequestDto`, `roleCodeSchema` from `@clario/shared-contracts` and `MFA_CODE_MAX_LENGTH` from `./auth.totp.js`; added `mfaEnrollRequestBodySchema` (= `emptyRequestBodySchema`), `mfaVerifyRequestBodySchema` (`{ totpCode: z.string().trim().min(1).max(MFA_CODE_MAX_LENGTH) }`), `sessionContextRequestBodySchema` (`{ targetRole: roleCodeSchema, coordinatorAppointmentId: z.uuid().optional() }`), plus `MfaVerifyRequestBodyDtoParity` / `SessionContextRequestBodyDtoParity` reusing existing `Assert`/`SameKeys`.
- [x] `auth.totp.ts`: added exported `MFA_CODE_MAX_LENGTH = 64` (with justification comment); TOTP constants: `TOTP_SECRET_BYTES=20`, `TOTP_DIGITS=6`, `TOTP_PERIOD_SECONDS=30`, `TOTP_WINDOW_STEPS=1`, `TOTP_ALGORITHM="SHA1"`, `TOTP_ISSUER="Clario"`, `RECOVERY_CODE_COUNT=10`, `RECOVERY_CODE_BYTES=8`; exports `generateTotpSecret`, `generateTotpCode`, `verifyTotpCode`, `isTotpCodeShape`, `generateRecoveryCodes`, `normalizeRecoveryCode`, `hashRecoveryCode`, `buildTotpProvisioningUri`.
- [x] `auth.service.ts`: `AuthServiceDeps.mfa: MfaRepository` + field + constructor assignment; imports TOTP functions and new types/`SessionContextPatch`; added `enrollMfa(sessionId)`, `verifyMfa(input)`, `updateSessionContext(input)`, private `loadEnrollment`, `consumeRecoveryCode`, `countRecoveryCodes`, `persistSessionUpgrade(state, patch, revertPatch, operation)`; module-level `invalidMfaCode()`.
- [x] `auth.service.ts` coordinator gap fixed: `updateSessionContext` fresh-loads appointments via `loadCoordinatorScopes` (renamed from `loadCoordinatorScopesForRevalidation`, 3 occurrences), persists fresh `coordinatorAppointments` into state; uses `state.assignedRoles` for the target-role check.
- [x] `auth.controller.ts`: added `mfaEnroll` (201 → `{secret, provisioning_uri, recovery_codes}`), `mfaVerify` (200 → `{session_id, recovery_codes_remaining, expires_at_utc, inactivity_timeout_minutes}`), `sessionContext` (200 → `{session_id, active_role, active_coordinator_scope, mfa_required, mfa_verified, next_step, inactivity_timeout_minutes, expires_at_utc}` with `next_step = mfaMandatory && !mfaVerified ? "MFA_CHALLENGE_REQUIRED" : null`, `mfaMandatory = mfaRequired || MANDATORY_MFA_ROLES.includes(activeRole)`); all registered in the return object; imports `MANDATORY_MFA_ROLES`, `MfaVerifyRequestBody`, `SessionContextRequestBody`.
- [x] `auth.routes.ts`: registered `POST /mfa/enroll`, `POST /mfa/verify`, `PUT /session/context` (body validator + `requireSession`); updated file doc comment; imports the three new schemas. Mounted under `app.use("/api/v1/auth", authRouter)` (app.ts:23) so full paths are `/api/v1/auth/mfa/enroll`, `/api/v1/auth/mfa/verify`, `/api/v1/auth/session/context`.
- [x] `prisma-session.repository.ts`: added `updateContext` (writes only present fields, `where: {id, is_revoked:false}`, returns `count>0`); imports `RoleCode`, `SessionContextPatch`.
- [x] NEW `backend/src/infrastructure/auth/prisma-mfa.repository.ts`: `PrismaMfaRepository` with `PayloadCipher` default `new PayloadCipher(env.OUTBOX_PAYLOAD_ENCRYPTION_KEY)`, AAD `AUTH_MFA_TOTP|${userId}`; `findEnrollment` returns `{enrolled:true, secret:null}` on missing/corrupt/undecryptable seed (logs via `baseLogger`); `enroll` = `users.updateMany({where:{id, account_status:"ACTIVE"}, data:{mfa_enrolled:true, mfa_secret_encrypted, mfa_recovery_codes_hash, updated_at}})`; `consumeRecoveryCode` = read digests → CAS `updateMany` with `mfa_recovery_codes_hash: { equals: stored }`; `countRecoveryCodes` filters string digests.
- [x] `auth.dependencies.ts`: `mfa: new PrismaMfaRepository()` in `authService`.
- [x] `auth.fakes.ts`: imports for `EnrollMfaInput`/`MfaEnrollmentState`/`MfaRepository`/`SessionContextPatch`; `FakeSessionRepository.updateContextShouldFail` + `updateContext`; NEW `FakeMfaRepository` (flags: `findShouldFail`, `enrollShouldFail`, `enrollReturnsFalse`, `consumeShouldFail`, `countShouldFail`, `corruptSecretFor`, helper `digestsOf`); `FakeAuthFixture.mfa` + wiring in `createFakeAuthFixture`.
- [x] `auth.integration.test.ts`: import `PrismaMfaRepository`; `mfa: new PrismaMfaRepository(db, new PayloadCipher(OUTBOX_KEY))` in the test's `new AuthService({...})` (line ~230).
- [x] Typecheck passes: `npx tsc --noEmit` → `exit=0` (verified twice, after all edits including the coordinator-scope fix).

### In Progress
- [ ] Writing the test suite (first: `backend/src/tests/modules/auth/auth.totp.test.ts`); had just read `backend/src/modules/auth/auth.totp.ts` to confirm exported API before writing assertions.

### Blocked
- (none)

## Key Decisions
- **Fresh coordinator scopes in `updateSessionContext`**: `state.coordinatorAppointments` is only populated at login when `activeRole === PROJECT_COORDINATOR`, so a supervisor switching in saw an empty list (and an empty list makes revalidation's `.every()` vacuously pass). Fresh-load + persist per FR-227/BR-03 semantics; role check still uses session `assignedRoles` (matches what the UI/session context shows).
- **`loadCoordinatorScopesForRevalidation` → `loadCoordinatorScopes`**: now serves both revalidation and the switch path; renamed for honesty.
- **`persistSessionUpgrade` order**: write row first (`sessions.updateContext`; `false` → `sessionRevoked()`; throw → 503), then Redis state; on Redis failure compensate the row with `revertPatch` (a failed revert leaves copies disagreeing → next request fails closed).
- **`verifyMfa` order**: loadLiveSession → assertNotLocked → loadEnrollment (not enrolled → `MFA_ENROLLMENT_REQUIRED`; enrolled+null secret → 503) → verify (TOTP via `isTotpCodeShape` else recovery digest) → failure: `recordLoginFailure` + 400 `invalidMfaCode()`; success: `recordLoginSuccess` → `countRecoveryCodes` (503 on error, *before* upgrade so no verified session exists behind a failed request) → persist upgrade `{mfaVerified:true}` / revert `{mfaVerified:false}`.
- **`enrollMfa`**: 400 `VALIDATION_ERROR` when `state.mfaVerified` (no re-binding after challenge); `enroll` returning `false` → 403-ish `UNAUTHENTICATED` "The account is no longer active."; Redis state write failure → 503 (codes never delivered, re-enroll yields fresh pair); returns `{secret, provisioningUri, recoveryCodes}` once.
- **Recovery code single-use enforced by DB CAS** (`equals` raw stored JSON), not read-then-write; fake mirrors with `splice`.
- **MFA seed encrypted with existing `PayloadCipher` + row-bound AAD** (no new env var; reuses `OUTBOX_PAYLOAD_ENCRYPTION_KEY`); decrypt failure reported as "enrolled, unreadable seed" → service 503, never "not enrolled".
- **`MFA_CODE_MAX_LENGTH = 64`** in `auth.totp.ts` (recovery code = 19 chars + whitespace headroom); avoids the initially-referenced nonexistent `MFA_TOTP_CODE_MAX_LENGTH`.
- **Duplicate `Assert`/`SameKeys` declarations removed** from schemas (they already exist for login parity).
- **String-enum assignability confirmed**: shared `RoleCode` enum members are assignable to generated `role_code_enum` literal union (write direction), so `updateContext` data typing works; `roleCodeSchema = z.enum(RoleCode)` infers to `RoleCode`.

## Next Steps
1. Create `backend/src/tests/modules/auth/auth.totp.test.ts`: RFC 6238 Appendix B vectors with secret `12345678901234567890` → base32 `GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ`, 6-digit expectations = last 6 of the 8-digit vectors: t=59→`287082`, 1111111109→`081804`, 1111111111→`050471`, 1234567890→`005924`, 2000000000→`279037`, 20000000000→`353130`; ±30s window accepted / ±60s rejected; `isTotpCodeShape` cases; lowercase/padded base32 secret accepted; `generateTotpSecret` (32 chars, A-Z2-7) and `generateTotpCode`↔`verifyTotpCode` round trip; 10 unique `XXXX-XXXX-XXXX-XXXX` recovery codes; `normalizeRecoveryCode` (case/whitespace/dash insensitive, 16 hex); `hashRecoveryCode` stable + format-insensitive + 64 hex; `buildTotpProvisioningUri` (`otpauth://totp/`, issuer, encoded account, secret, `&algorithm=SHA1&digits=6&period=30`).
2. Extend `backend/src/tests/modules/auth/auth.schemas.test.ts` with `mfaVerifyRequestBodySchema` (trim, min 1, max 64, unknown field rejected), `sessionContextRequestBodySchema` (valid role, unknown role, non-UUID appointment, extra key rejected), `mfaEnrollRequestBodySchema` (absent body ok, any field rejected).
3. Extend `backend/src/tests/modules/auth/auth.service.test.ts` (uses `seededFixture(roles)` + `stateOf` + local `expectRejected`-style helper asserting `AppError.code`): enroll happy path (`fixture.mfa.digestsOf(USER_ID)` has 10 digests, state `mfaEnrolled` true, `provisioning_uri` prefix), enroll-after-verified 400, enroll 503 paths (`enrollShouldFail`, `enrollReturnsFalse`, `sessionStore.set` failure), verify with `generateTotpCode(secret, now)` → `mfaVerified` true in both row and state + `recoveryCodesRemaining: 10`, wrong code → 400 + protection failure recorded, recovery-code verify consumes one digest and is single-use, not-enrolled → `MFA_ENROLLMENT_REQUIRED`, `corruptSecretFor` → 503, lockout → `ACCOUNT_TEMPORARILY_LOCKED`, `countShouldFail` → 503 with no upgrade, `updateContextShouldFail` → 503 (row write) and Redis-failure → row compensated; context switch: unassigned role → `OUT_OF_ASSIGNMENT_SCOPE`, coordinator without `coordinatorAppointmentId` → 400 `coordinatorAppointmentId`, foreign/absent appointment → scopeDenied, coordinator switch success (fresh `seedCoordinatorScopes`), non-coordinator with appointment id → 400, inactivity timeout changes with role.
4. Extend `backend/src/tests/modules/auth/auth.routes.test.ts`: wiring/status/body-validation for the three routes (401 unauthenticated, 400 unknown field).
5. Extend `backend/src/tests/modules/auth/auth.integration.test.ts` with an F-65 `describe` (testcontainers Postgres/Redis) covering enroll→verify round trip, recovery-code single use at the SQL CAS level, and context switch persistence.
6. Run `pnpm --filter backend typecheck` and the backend test suite (`pnpm --filter backend test` / targeted vitest files); fix any failures.
7. Final review pass: comments/doc references (F-65 §numbers, FR/SEC/BR ids), ensure no placeholders, re-read full `auth.totp.ts` tail (output was truncated at `MFA_CODE_MAX_LENGTH` doc comment).

## Critical Context
- Full command names: `enrollMfa(sessionId: UUID): Promise<MfaEnrollResult>`, `verifyMfa(input: MfaVerifyInput): Promise<MfaVerifyResult>`, `updateSessionContext(input: SessionContextInput): Promise<SessionContextResult>`, private `persistSessionUpgrade(state, patch, revertPatch, operation)`.
- TOTP helpers signature reminder: `verifyTotpCode(secret: string, code: string, unixSeconds: number): boolean` (window ±1 step), `generateTotpCode(secret, unixSeconds)`, `isTotpCodeShape(code)` = `/^\d{6}$/`, `buildTotpProvisioningUri({secret, account})` (called with `account: state.email`), `hashRecoveryCode(normalized)`, `normalizeRecoveryCode`, `generateRecoveryCodes()` (default 10).
- Repo test helpers: `USER_ID = "22222222-2222-4222-8222-222222222222"`, `INSTITUTION_ID = "11111111-1111-4111-8111-111111111111"`, `PASSWORD`/`LOGIN_BODY`/`LOGIN_PAYLOAD` (ip `203.0.113.10`), `coordinatorScope()` default appointment `33333333-3333-4333-8333-333333333333` (also has `programmeCode`, `departmentId`), `seedCoordinatorScopes(fixture, scopes, userId?, institutionId?)`.
- `SessionState` fields (auth.types.ts:26-49): `sessionId, userId, fullName, email, institutionalIdNumber, institutionId, institutionName, institutionCode, institutionTimezone, subscriptionStatus, gracePeriodEndsAtUtc, assignedRoles, activeRole, mfaRequired, mfaEnrolled, mfaVerified, coordinatorAppointments, activeCoordinatorScope, inactivityTimeoutMinutes, createdAtUtc, expiresAtUtc, lastActivityAtUtc`.
- `assertRoleScopeStillValid` (auth.service.ts ~995): revokes on any removed role or (when active role is coordinator) any removed scope; empty `coordinatorAppointments` passes vacuously — the reason the fresh load was needed.
- `MANDATORY_MFA_ROLES = [PLATFORM_ADMIN, INSTITUTIONAL_ADMIN, PROJECT_COORDINATOR]`; `RoleCode` is a TS string enum (shared/enums/contracts.ts:84).
- Error-helper locations in `auth.service.ts`: `fieldError` (99), `authenticationFailed` (111), `lockedOut` (118), `verificationBusy` (132), `sessionRevoked` (~139), `scopeDenied` (~146), `invalidMfaCode` (after `scopeDenied`); private helpers `loadLiveSession` (719), `ttlSeconds` (785), `assertNotLocked` (820), `recordLoginFailure` (842), `noteLoginFailure` (862), `recordLoginSuccess` (877).
- Line map after edits (service): `heartbeat` ~494, `enrollMfa`/`verifyMfa`/`updateSessionContext`/F-65 helpers between ~510-900, `loadCoordinatorScopes` at 1078, file ends ~1450.
- Prisma `users` MFA columns (schema.prisma 1187-1190): `mfa_required Boolean @default(false)`, `mfa_enrolled Boolean @default(false)`, `mfa_secret_encrypted String?`, `mfa_recovery_codes_hash Json?`; `user_sessions` has `mfa_verified`, `active_role role_code_enum`, `active_coordinator_appointment_id`, `inactivity_timeout_minutes`.
- Generated Prisma enums: `backend/src/generated/prisma/enums.ts:252` `role_code_enum` const object → literal union type.
- Repo-wide grep needs `--include="*.ts"` quoted in zsh; `echo ===` fails in zsh (`== not found`) — use `echo ---`.
- Only three `new AuthService(...)` sites exist: `auth.dependencies.ts:35`, `auth.fakes.ts:625`, `auth.integration.test.ts:230` — all already updated with `mfa`.
- No production code uses `new PayloadCipher(...)` other than `prisma-account.repository.ts` (pattern copied) — the outbox relay that consumes `OUTBOX_PAYLOAD_ENCRYPTION_KEY` is a later feature.

## File Operations
### Read
- backend/src/modules/auth/auth.totp.ts (full, tail output truncated while gathering exports for the test)
- backend/src/modules/auth/auth.service.ts (lines 1-70, 90-160, 199-400, 460-510, 715-825, 820-920, 995-1075)
- backend/src/modules/auth/auth.controller.ts (lines 1-260)
- backend/src/modules/auth/auth.routes.ts (full)
- backend/src/modules/auth/auth.dependencies.ts (full)
- backend/src/modules/auth/auth.ports.ts (tail + `NewSessionRow`)
- backend/src/modules/auth/auth.types.ts (`SessionState`, `LoginInput`, `HeartbeatResult`)
- backend/src/infrastructure/auth/prisma-session.repository.ts (full)
- backend/src/infrastructure/auth/prisma-account.repository.ts (lines 1-30, 70-175)
- backend/src/infrastructure/security/payload-cipher.ts (grep of API)
- backend/src/config/env.ts (payload key schema region)
- backend/prisma/schema.prisma (lines 1140-1200)
- backend/src/generated/prisma/enums.ts (grep of `role_code_enum`)
- backend/src/app.ts (grep of mounts)
- backend/src/tests/modules/auth/auth.fakes.ts (lines 1-120, 155-342, 495-560, 655-720, 720-830)
- backend/src/tests/modules/auth/auth.schemas.test.ts (lines 1-60, 330-360)
- backend/src/tests/modules/auth/auth.service.test.ts (lines 30-60 + greps)
- backend/src/tests/modules/auth/auth.integration.test.ts (lines 1-45, 200-270)
- backend/tsconfig.json
- shared/src/enums/contracts.ts (grep of `RoleCode`)
- shared/src/schemas/domain-enums.ts, shared/src/schemas/index.ts (greps)

### Modified
- backend/src/modules/auth/auth.ports.ts — `SessionContextPatch`, `SessionRepository.updateContext`, `MfaEnrollmentState`, `EnrollMfaInput`, `MfaRepository`
- backend/src/modules/auth/auth.types.ts — `MfaEnrollResult`, `MfaVerifyInput`, `MfaVerifyResult`, `SessionContextInput`, `SessionContextResult`
- backend/src/modules/auth/auth.schemas.ts — import additions, `mfaEnrollRequestBodySchema`, `mfaVerifyRequestBodySchema`, `sessionContextRequestBodySchema`, `MfaVerifyRequestBodyDtoParity`, `SessionContextRequestBodyDtoParity`
- backend/src/modules/auth/auth.totp.ts — `MFA_CODE_MAX_LENGTH = 64`
- backend/src/modules/auth/auth.service.ts — `mfa` dep, `enrollMfa`, `verifyMfa`, `updateSessionContext`, `persistSessionUpgrade`, `loadEnrollment`, `consumeRecoveryCode`, `countRecoveryCodes`, `invalidMfaCode`, fresh coordinator-scope load, rename to `loadCoordinatorScopes`
- backend/src/modules/auth/auth.controller.ts — `mfaEnroll`, `mfaVerify`, `sessionContext` handlers + return-type entries + imports
- backend/src/modules/auth/auth.routes.ts — three routes + schema imports + doc comment
- backend/src/modules/auth/auth.dependencies.ts — `mfa: new PrismaMfaRepository()` + import
- backend/src/infrastructure/auth/prisma-session.repository.ts — `updateContext` + `RoleCode`/`SessionContextPatch` imports + comment fix (`persistSessionUpgrade`)
- backend/src/infrastructure/auth/prisma-mfa.repository.ts — NEW file (`PrismaMfaRepository`)
- backend/src/tests/modules/auth/auth.fakes.ts — port imports, `updateContextShouldFail` + `updateContext`, NEW `FakeMfaRepository`, fixture `mfa` field + wiring + return
- backend/src/tests/modules/auth/auth.integration.test.ts — `PrismaMfaRepository` import + `mfa` dep in `new AuthService`
