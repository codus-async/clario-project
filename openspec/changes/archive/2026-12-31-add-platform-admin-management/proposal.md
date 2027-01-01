## Why

F-01/F-02 platform routes exist, but there is no supported way to create the
first Platform Admin, and no F-05 management surface for the admins after
that. Prompt 2.4 delivers F-05; the env-driven bootstrap is the operational
provisioning step approved in the next-slice plan (Step 1) that makes FR-018
reachable on a fresh deployment. The `users` table, platform-admin unique
email index, `chk_platform_vs_tenant_user` (platform rows must carry
`mfa_required = TRUE`), F-64 activation and F-65 MFA enrolment already exist.

## What Changes

- Bootstrap command (`pnpm --filter backend bootstrap:platform-admin`):
  idempotent, env-driven (`BOOTSTRAP_PLATFORM_ADMIN_NAME`/`_EMAIL`, both or
  neither). Creates the first Platform Admin as `INVITED` with a one-time
  activation token delivered through the transactional outbox (F-71) and an
  audit record (F-82). Refuses (no-op) when any `ACTIVE` or `INVITED`
  platform admin already exists, so it can never mint a second bootstrap
  admin or reset an existing one; if only `DEACTIVATED` admins remain it may
  run again as the recovery path.
- Extend the F-01 platform module with the Module A F-05 routes, behind the
  existing PEP platform-admin + verified-MFA gate:
  - `GET /api/v1/platform/admins` — list with account/MFA status, last login.
  - `POST /api/v1/platform/admins/invite` — invite by full name + email
    (FR-018); duplicate email (any account, to keep login unambiguous)
    rejected as a field error; audit + outbox invitation in one transaction.
  - `POST /api/v1/platform/admins/{user_id}/deactivate` — revokes sessions
    immediately (FR-020); self-deactivation and last-active-admin
    deactivation blocked (FR-021, AC-F05-02); audit entry.
- New outbox event `PLATFORM_ADMIN_INVITATION` with a relay renderer
  (activation deep link, token decrypted from the AAD-bound envelope).
- New audit action codes `PLATFORM_ADMIN_BOOTSTRAPPED`,
  `PLATFORM_ADMIN_INVITED`, `PLATFORM_ADMIN_DEACTIVATED` (BR-28).
- MFA enforcement (FR-019, AC-F05-01) reuses F-64/F-65: invited admins are
  created with `mfa_required = TRUE`, activation preserves it, every login
  starts `PRE_MFA`, and the PEP blocks platform routes until enrolment +
  verification complete.

## Capabilities

### New Capabilities

- `platform-admins`: FR-018, FR-019, FR-020, FR-021

### Modified Capabilities

- `audit`: FR-281 — three new platform-level action codes (BR-28).

## Non-goals

- Resend-invitation, rename, reactivate endpoints (F-05 §D lists them as
  console actions; the REST contract Module A defines only the three routes
  above — defer until the contract grows).
- F-03/F-04 subscription state, payments, client/frontend work.
- Database schema or migration changes — none needed.

## Impact

- **Code:** `backend/src/modules/platform/*` (admin service/serializer/
  schemas, controller/routes/deps), `backend/src/bootstrap-platform-admin.ts`,
  `backend/src/config/env.ts` + `.env.example`,
  `backend/src/infrastructure/outbox/*` (event + renderer),
  `backend/src/infrastructure/audit/audit-writer.ts` (action codes),
  `backend/package.json` scripts, tests under
  `backend/src/tests/modules/platform/` and outbox template tests.
- **Baselines extended (cited, not duplicated):** FR-018..FR-021,
  AC-F05-01/02, feature spec §F-05, REST Module A, schema `users`.
- **No changes to:** database schema, migrations, generated Prisma client,
  shared contracts, client app.
