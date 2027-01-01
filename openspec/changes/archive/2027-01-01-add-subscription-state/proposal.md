## Why

F-01 institutions and F-02 plans exist, but nothing links them: no
`institutional_subscriptions` row can be created through the API, the F-04
grace settings have no surface, and the F-66 PEP subscription gate reads a
session `subscriptionStatus` that login hardcodes to `null`, so F-70
enforcement never engages. Slice 2 Step 3 closes that gap.

## What Changes

- Platform (Module A, PA + verified MFA): list subscriptions filterable by
  status/plan/renewal window (FR-010); assign/change an institution's plan
  with contracted price/capacity snapshotted from the plan (manual/offline
  activation until F-67 payments land); manual status transitions
  (activate/renew, expire, cancel) with reason; billing-profile update
  (FR-012); grace-period settings read/update incl. OD-06 permission-matrix
  toggles (FR-015, FR-017); per-subscription grace override with mandatory
  justification (FR-015).
- Institution (Module B, IA + verified MFA, own tenant only): view current
  subscription + plan + grace countdown + payment history (FR-011); update
  billing profile (FR-012); select an ACTIVE plan (capacity-validated,
  AC-F03-02) which parks the subscription in `PENDING_PAYMENT` — payment
  initiation itself is F-67 and stays out.
- Time-driven lifecycle (FR-016): `ACTIVE` past period end enters
  `GRACE_PERIOD` for the effective grace days (override ?? platform default,
  14) evaluated as calendar days in the institution timezone, then
  `EXPIRED`; zero grace expires immediately. Transitions are reconciled
  lazily on read/login/request and by a worker sweep, persisted with a
  SYSTEM audit entry and a billing-email outbox notification.
- PEP integration: login populates `subscriptionStatus`/`gracePeriodEndsAtUtc`
  from the real row and `resolveSession` refreshes it per request, so gate 5
  (FR-243/FR-244) enforces with live data. Institutions without a
  subscription keep `null` (no enforcement) until assigned.
- F-01 directory/detail now report real `subscription_status`,
  `max_user_capacity`, and a subscription summary instead of honest nulls.
- New audit codes (BR-28) and outbox event `SUBSCRIPTION_STATUS_CHANGED`
  with relay renderer.

## Capabilities

### New Capabilities

- `subscriptions`: FR-010–FR-017

### Modified Capabilities

- `billing`: FR-243–FR-245 gate now fed real state; FR-017 matrix stored.
- `audit`: new subscription action codes (BR-28).

## Non-goals

- Payment initiation/webhooks/verification (F-67–F-69, OD-09 gateway).
- Invoice generation/download; payment history is read-only and empty until
  F-67 writes transactions.
- Client UI. Database schema/migration changes — none needed.

## Decisions where the baseline is silent

- REST defines no assignment endpoint (selection is F-67 payment initiation);
  platform assign + IA select-plan are the pre-gateway manual equivalents.
- `GRACE_PERIOD` is time-driven only; manual transitions cannot target it.
- Selecting a plan while `ACTIVE`/`GRACE_PERIOD` is rejected (would silently
  restrict a paying tenant); renewal selection applies from
  `PENDING_PAYMENT`/`EXPIRED`/`CANCELLED` or no subscription.
