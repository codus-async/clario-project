## Why

Prompt 2.2 delivers F-02 Subscription Plan Management: the Platform Admin
catalogue of institutional subscription plans priced in NGN kobo. The
`subscription_plans` table and both enums already exist (`docs/clario_mvp_schema.sql`),
but no billing module exposes the create/list/update routes, and no plan
mutations are audited. Without this slice, F-03 cannot let institutions select
a plan (FR-013).

## What Changes

- Add a new `backend/src/modules/billing` module (mirroring the F-01 platform
  layout) exposing the three Module A plan routes:
  - `GET /api/v1/platform/subscription-plans` — list every plan (`DRAFT`,
    `ACTIVE`, `ARCHIVED`).
  - `POST /api/v1/platform/subscription-plans` — create a plan, price stored as
    integer kobo.
  - `PATCH /api/v1/platform/subscription-plans/{plan_id}` — update fields and
    transition status, including archive.
  - No `DELETE`: archiving sets `status = ARCHIVED` only (FR-009).
- Reuse the existing F-01 PEP gate (`/api/v1/platform` already requires
  `active_role = PLATFORM_ADMIN` and a verified MFA session, SEC-06) and the
  F-82 `writeAuditLog` helper; add `PLAN_CREATED`, `PLAN_UPDATED` and
  `PLAN_ARCHIVED` action codes.
- Enforce the plan field bounds from the schema: `plan_code` 2–30 (CITEXT,
  case-insensitive unique), `plan_name` 1–120 (case-sensitive unique),
  `price_kobo` integer ≥ 0, `max_user_capacity` 1–5000, interval
  `ANNUAL|SEMESTER_SESSION|MONTHLY`, status `DRAFT|ACTIVE|ARCHIVED`.
- Map duplicate `plan_code`/`plan_name` to `400 VALIDATION_ERROR` field errors
  and unknown `plan_id` to `404 RESOURCE_NOT_FOUND` (RFC 9457).
- Derive `subscribed_institutions_count` from `institutional_subscriptions`
  without touching those rows; updates only affect future selections
  (FR-008), and archiving leaves existing subscriptions unaffected (FR-009,
  DAT-01, AC-F02-02).

## Capabilities

### New Capabilities

- `subscription-plans`: FR-007, FR-008, FR-009

### Modified Capabilities

- `audit`: FR-281 — three new platform-level plan action codes recorded through
  the existing append-only writer (BR-28).

## Non-goals

- F-03/F-04 subscription lifecycle, renewals or billing management
- F-67/F-68 payments, gateway integration or invoicing
- Grace-period behaviour or scheduled expiry jobs
- The Institutional Admin read-only plan picker (F-03)
- F-05 Platform Admin account management or F-08 academic-record blocking
- Database schema or migration changes — `subscription_plans` and both enums
  already exist
- Client/frontend work

## Impact

- **Code:** new `backend/src/modules/billing/*`; `backend/src/app.ts` mounts the
  billing router after the PEP; `backend/src/infrastructure/audit/audit-log.ts`
  gains the plan action codes; tests under `backend/src/tests/modules/billing/`
  and the platform-path assertions in the PEP middleware tests
- **Baselines extended (cited, not duplicated):**
  `docs/consolidated_functional_requirements.md` (FR-007..009),
  `docs/consolidated_acceptance_criteria.md` (AC-F02-01, AC-F02-02),
  `docs/clario_mvp_feature_specification1.md` §F-02,
  `docs/clario_mvp_rest_and_openapi_contract_specification.md` Module A,
  `docs/clario_mvp_schema.sql` (`subscription_plans`),
  `docs/clario_mvp_shared_contracts.ts` (`SubscriptionPlanDto`)
- **No changes to:** database schema, migrations, generated Prisma client,
  platform module, shared contracts, client app
