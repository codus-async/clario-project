# Tasks — add-subscription-plan-management

## 1. Contracts and module skeleton

- [x] 1.1 Add `PLAN_CREATED`, `PLAN_UPDATED`, `PLAN_ARCHIVED` to `AUDIT_ACTIONS` in `backend/src/infrastructure/audit/audit-log.ts` (FR-281, BR-28)
- [x] 1.2 Create `backend/src/modules/billing/subscription-plan.serializer.ts` with the snake_case wire shape (`price_kobo` number, timestamps, `subscribed_institutions_count`) (F-02 G)
- [x] 1.3 Create `backend/src/modules/billing/schemas/subscription-plan.schemas.ts`: create body, partial update body, `plan_id` params; schema bounds from `subscription_plans` (FR-007)
- [x] 1.4 Create `backend/src/modules/billing/subscription-plan.types.ts` and `deps.ts` (`BillingDependencies` incl. `runInTenantTransaction`, `runInInstitutionScopeTransaction`, audit writer) (F-02)

## 2. Service — create, list, update/archive

- [x] 2.1 `createPlan`: insert plan in `runInTenantTransaction`, integer kobo (`BigInt`), `created_by_actor_id`, `PLAN_CREATED` audit in the same transaction (FR-007, AC-F02-01)
- [x] 2.2 Map duplicate `plan_code` / `plan_name` (`P2002`) to `400 VALIDATION_ERROR` field errors (FR-007)
- [x] 2.3 `listPlans`: all statuses ordered `created_at DESC, id DESC`; derive `subscribed_institutions_count` from `institutional_subscriptions` (FR-007, F-02 D)
- [x] 2.4 `updatePlan`: partial update + status transition; unknown id → `404 RESOURCE_NOT_FOUND`; `PLAN_UPDATED` / `PLAN_ARCHIVED` audit with previous + resulting state (FR-008, FR-009, BR-28)
- [x] 2.5 Never mutate `institutional_subscriptions`; archiving leaves contracted price/capacity and subscription status intact (FR-008, FR-009, AC-F02-02, DAT-01)
- [x] 2.6 Compute cross-tenant counts via `withInstitutionScopeTransaction` per institution (RLS-safe; no superuser reads) (BR-01, SEC-09)

## 3. HTTP wiring

- [x] 3.1 Create `billing.controller.ts`, `billing.routes.ts`, `billing.dependencies.ts` (create/list/update only; no DELETE route) (FR-009)
- [x] 3.2 Mount `billingRouter` at `/api/v1/platform` after the existing `platformRouter` in `backend/src/app.ts` (F-66/PEP)
- [x] 3.3 Reuse the existing platform PEP gate; add billing-path assertions in `backend/src/tests/modules/access-control/pep.middleware.test.ts` (401/403 pre-MFA/non-platform) (AC-F01-04, SEC-06)

## 4. Tests

- [x] 4.1 Schema tests: valid create, code uppercasing, DRAFT default, negative/non-integer price, capacity 0/5001, unknown interval, unknown field, empty PATCH, malformed `plan_id` (FR-007)
- [x] 4.2 Serializer tests: `BIGINT` kobo → number, ISO timestamps, count passthrough, enum casting (F-02 G)
- [x] 4.3 Service integration (testcontainers Postgres): create + audit, duplicate code (case-insensitive) and name, list with counts, update + audit, unknown id 404, archive in use leaves subscription untouched, DB delete blocked by FK (AC-F02-01, AC-F02-02, FR-008, FR-009)
- [x] 4.4 Route tests: PEP gates the billing paths (no session 401, non-platform 403, pre-MFA 403, verified platform admin 200) (SEC-06, AC-F01-04)

## 5. Verification and delivery

- [x] 5.1 `pnpm --filter @clario/shared-contracts build`
- [x] 5.2 `pnpm -r --if-present typecheck`
- [x] 5.3 `pnpm --filter backend exec vitest run src/tests/modules/billing src/tests/modules/access-control/pep.middleware.test.ts`
- [x] 5.4 `pnpm --filter backend build`
- [x] 5.5 OpenSpec validation / delta-spec review; update the continuity ledger
