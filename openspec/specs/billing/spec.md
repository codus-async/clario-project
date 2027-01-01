# Billing Specification

## Purpose

Behavioral index for subscription access enforcement (F-70) as implemented at
request time by the five-gate policy enforcement point, fed by real F-03/F-04
subscription state (populated at login, refreshed per request, reconciled for
grace/expiry). The payment lifecycle (F-67–F-69) is not built. The normative
requirements and acceptance criteria live in `/docs`; this file records only
what shipped and points back by ID.

## Requirements

### Requirement: [FR-243] Subscription state gates restricted operations
The system SHALL enforce the subscription permission policy at request
time using the institution's real F-03/F-04 state — populated at login
and refreshed on every session resolution (reconciling grace/expiry) —
allowing full access while `ACTIVE` or in `GRACE_PERIOD` and blocking
restricted writes once `EXPIRED`, `PENDING_PAYMENT`, or `CANCELLED`.
Institutions without a subscription row remain unenforced (`null`).

#### Scenario: Expired subscription blocks academic writes (AC-F70-02)
- **WHEN** an institution's subscription is `EXPIRED` and a non-admin
  actor attempts a write operation
- **THEN** the request is rejected with `SUBSCRIPTION_EXPIRED_RESTRICTED`
  before the operation runs

#### Scenario: Grace period keeps full academic access (AC-F70-01)
- **WHEN** the subscription is in `GRACE_PERIOD`
- **THEN** read and write operations proceed, with an expiry warning and
  grace countdown exposed on the billing view

#### Scenario: Renewal unblocks without re-login
- **WHEN** a Platform Admin manually renews an expired subscription
- **THEN** the institution's existing sessions pass the gate on the next
  request

_Source: `docs/clario_mvp_feature_specification5.md` §F-70 · FR-243 · AC-F70-01, AC-F70-02 · code: `backend/src/modules/access-control/pep.policy.ts`, `backend/src/modules/auth`_

### Requirement: [FR-244] Data preservation and billing access during restriction
The system SHALL preserve academic data and audit records during
`GRACE_PERIOD` or `EXPIRED` states, keep reads and data export
available, and always allow an Institutional Admin to reach billing,
renewal, and data-export routes (`/api/v1/institution/billing/*` is
classified non-confidential and billing-exempt).

#### Scenario: Institutional Admin can always renew
- **WHEN** an Institutional Admin in an expired institution updates the
  billing profile or selects a plan
- **THEN** the request is allowed so renewal can complete

_Source: `docs/clario_mvp_feature_specification5.md` §F-70 · FR-244 · AC-F70-02 · code: `backend/src/modules/access-control/pep.policy.ts`_
### Requirement: [FR-245] Policy driven by configuration
The system SHALL classify billing/renewal and confidential routes from
configuration rather than per-route policy code.

#### Scenario: Configured billing routes stay exempt
- **WHEN** the policy options define the billing path segments
- **THEN** an Institutional Admin's matching paths are exempt from the write block without changing enforcement code

_Note: The billing/confidential carve-outs are configurable, but a full OD-06 policy matrix (per-status permission sets) is not implemented; write-method classification is fixed._
_Source: `docs/clario_mvp_feature_specification5.md` §F-70 · FR-245 · OD-06, GAP-10 · code: `backend/src/modules/access-control/pep.types.ts`, `pep.policy.ts`_
