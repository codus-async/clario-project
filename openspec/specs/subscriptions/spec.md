# Subscriptions Specification

## Purpose

Behavioral index for institutional subscription and grace-period
management (Clario F-03/F-04): platform assignment and lifecycle,
institution billing view/profile/plan selection, configurable grace
periods, and time-driven grace/expiry feeding the F-70 PEP gate.
Payments (F-67–F-69) are not built; selection parks in
`PENDING_PAYMENT` and activation is manual. The normative requirements
live in `/docs`; this file records only what shipped.

## Requirements

### Requirement: [FR-010] Platform subscription directory
The system SHALL let a verified Platform Admin list all institutional
subscriptions filterable by status, plan, and renewal window, with
contracted terms, active-user count, and grace countdown.

#### Scenario: Filter by status
- **WHEN** a Platform Admin lists subscriptions with `status=EXPIRED`
- **THEN** only expired subscriptions are returned, renewal-date ascending

_Source: `docs/clario_mvp_feature_specification1.md` §F-03 · FR-010 · code: `backend/src/modules/billing`_

### Requirement: [FR-011] Institution billing view
The system SHALL let an Institutional Admin view their own institution's
plan, status, validity dates, grace countdown, billing profile, and
payment history, and no other tenant's (BR-01).

#### Scenario: Cross-tenant isolation (AC-F03-03)
- **WHEN** an Institutional Admin of institution A requests billing
- **THEN** only A's subscription is returned; the tenant is taken from the
  session, never from client input, and RLS scopes every read

_Source: `docs/clario_mvp_feature_specification1.md` §F-03 · FR-011 · AC-F03-03 · code: `backend/src/modules/billing`_

### Requirement: [FR-012] Billing profile update
The system SHALL let Platform Admins and the institution's own
Institutional Admin update billing legal name, email, address, tax/RC
number, and contact phone, audited in the same transaction (BR-28).

#### Scenario: Billing update saved and audited (AC-F03-01, profile half)
- **WHEN** an Institutional Admin updates billing legal name and email
- **THEN** the profile is saved and a
  `SUBSCRIPTION_BILLING_PROFILE_UPDATED` audit entry is written

_Source: `docs/clario_mvp_feature_specification1.md` §F-03 · FR-012 · AC-F03-01 · code: `backend/src/modules/billing`_

### Requirement: [FR-013] Plan selection pending payment
The system SHALL let an Institutional Admin select an `ACTIVE` plan whose
capacity covers current active users, parking the subscription in
`PENDING_PAYMENT`; payment initiation itself is F-67. A Platform Admin
SHALL be able to assign/activate manually (offline payment) and perform
manual lifecycle transitions; `GRACE_PERIOD` is never a manual target.

#### Scenario: Capacity below active users blocked (AC-F03-02)
- **WHEN** an institution with more active users than the plan capacity
  selects that plan
- **THEN** selection is rejected with a `plan_id` validation error

#### Scenario: Draft/archived plan not selectable (AC-F02-02)
- **WHEN** a non-`ACTIVE` plan is selected or assigned
- **THEN** the request is rejected and existing subscriptions are unaffected

_Source: `docs/clario_mvp_feature_specification1.md` §F-03 · FR-013 · AC-F03-02 · code: `backend/src/modules/billing`_

### Requirement: [FR-014] Payment history read model
The system SHALL expose payment/invoice history linked to the
subscription; rows are written by F-67–F-69, so the history is empty
until payments land.

#### Scenario: Empty history before payments
- **WHEN** an institution with no transactions views billing
- **THEN** `payment_history` is an empty list, not an error

_Source: `docs/clario_mvp_feature_specification1.md` §F-03 · FR-014 · code: `backend/src/modules/billing`_

### Requirement: [FR-015] Grace period configuration
The system SHALL let a Platform Admin configure the platform default
grace period (integer 0–90 days) and per-subscription overrides with a
mandatory 10–300 char justification, audited (BR-28); changes recalculate
affected grace ends.

#### Scenario: Invalid grace rejected (AC-F04-02)
- **WHEN** a Platform Admin sets `-5` or a non-integer grace period
- **THEN** the request is rejected with `400 VALIDATION_ERROR`

_Source: `docs/clario_mvp_feature_specification1.md` §F-04 · FR-015 · AC-F04-02 · code: `backend/src/modules/billing`_

### Requirement: [FR-016] Time-driven grace and expiry
When an active subscription passes its period end without renewal, the
system SHALL transition it to `GRACE_PERIOD` until period end plus the
effective grace days as calendar days in the institution timezone, then
to `EXPIRED` (immediately when grace is zero), persisting the transition
with a SYSTEM audit entry and billing-email notification. Reconciliation
SHALL happen lazily on reads/login/requests and via the worker sweep.

#### Scenario: Grace calculation (AC-F04-01)
- **WHEN** a subscription expiring 2026-11-30 23:59:59 WAT with 14 grace
  days passes its period end
- **THEN** it is `GRACE_PERIOD` with grace end 2026-12-14 23:59:59 WAT

_Source: `docs/clario_mvp_feature_specification1.md` §F-04 · FR-016 · AC-F04-01 · BR-NEW-01 · code: `backend/src/modules/billing/subscription-state.ts`_

### Requirement: [FR-017] Grace/expired permission matrix configuration
The system SHALL store configurable permission-matrix toggles for the
`GRACE_PERIOD` and `EXPIRED` states (OD-06) alongside the grace default,
so finalising OD-06 needs no schema change; request-time enforcement
keeps the documented defaults (grace full access, expired writes blocked
with billing carve-out) until the matrix is wired into the PEP.

#### Scenario: Matrix toggles persist
- **WHEN** a Platform Admin updates grace settings with matrix toggles
- **THEN** the toggles are stored and returned by the settings endpoint

_Source: `docs/clario_mvp_feature_specification1.md` §F-04 · FR-017 · OD-06 · code: `backend/src/modules/billing`_
