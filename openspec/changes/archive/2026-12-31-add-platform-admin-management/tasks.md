# Tasks — add-platform-admin-management

## 1. Contracts and wiring

- [x] 1.1 Env: `BOOTSTRAP_PLATFORM_ADMIN_NAME`/`_EMAIL` (both or neither) in `config/env.ts` + `.env.example`; env tests
- [x] 1.2 Audit action codes `PLATFORM_ADMIN_BOOTSTRAPPED/INVITED/DEACTIVATED` (FR-281, BR-28)
- [x] 1.3 Outbox event `PLATFORM_ADMIN_INVITATION` + relay renderer (activation deep link) + template test (FR-018, F-71)
- [x] 1.4 Platform deps gain the Redis session store for deactivation revocation (FR-020)

## 2. Service — bootstrap, invite, list, deactivate

- [x] 2.1 `bootstrapPlatformAdmin`: advisory-locked, refuses when an ACTIVE/INVITED admin exists, atomic user + outbox + audit (FR-018)
- [x] 2.2 `invitePlatformAdmin`: duplicate-email (any account) field error, atomic INVITED user + outbox + audit (FR-018, AC-F05-01)
- [x] 2.3 `listPlatformAdmins`: account/MFA status, last login (F-05 §D)
- [x] 2.4 `deactivatePlatformAdmin`: self/last-active blocks (FR-021, AC-F05-02), session revocation DB + Redis, invitation token cleared, audit (FR-020)
- [x] 2.5 Schemas + serializer (snake_case wire, name 2–100, email bounds)

## 3. HTTP + command wiring

- [x] 3.1 Routes `GET /admins`, `POST /admins/invite`, `POST /admins/{user_id}/deactivate` on the platform router (PEP gate reused, SEC-06)
- [x] 3.2 Bootstrap entrypoint `src/bootstrap-platform-admin.ts` + `bootstrap:platform-admin` / `start:bootstrap:platform-admin` scripts; AGENTS.md note

## 4. Tests

- [x] 4.1 Schema/serializer unit tests
- [x] 4.2 Service integration (testcontainers): bootstrap create + refusal, invite + duplicate, list, deactivate self/last/session-revocation, audit + outbox rows (AC-F05-01/02)
- [x] 4.3 Outbox renderer test for the invitation event

## 5. Verification and delivery

- [x] 5.1 Shared build, typecheck, client lint, backend build, no-Docker suite
- [x] 5.2 End-to-end smoke on local PostgreSQL 16 + Redis: bootstrap → relay log dispatch → activate → login → MFA enrol/verify → F-01 create institution → invite second admin → deactivate checks
- [x] 5.3 Archive change into `openspec/specs/platform-admins/` after verification
