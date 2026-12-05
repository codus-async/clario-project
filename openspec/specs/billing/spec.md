# Billing Specification

## Purpose

Behavioral index for subscription access enforcement (F-70) as implemented at
request time by the five-gate policy enforcement point. The payment lifecycle
(F-67–F-69) and the scheduled expiry evaluation are not built: the gate reads a
subscription status the platform does not populate yet (`null`), so it currently
allows all traffic. The normative requirements and acceptance criteria live in
`/docs`; this file records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-243] Subscription state gates restricted operations
The system SHALL enforce the subscription permission policy at request time,
allowing full access while the subscription is `ACTIVE` or in `GRACE_PERIOD` and
blocking restricted writes once it is `EXPIRED`, `PENDING_PAYMENT` or
`CANCELLED`.

#### Scenario: Expired subscription blocks academic writes (AC-F70-02)
- **WHEN** an institution's subscription is restricted and a non-admin actor attempts a write operation
- **THEN** the request is rejected with `SUBSCRIPTION_EXPIRED_RESTRICTED` before the operation runs

#### Scenario: Grace period keeps full academic access (AC-F70-01)
- **WHEN** the subscription is in `GRACE_PERIOD`
- **THEN** read and write operations proceed under the configured grace policy

#### Scenario: Unpopulated status enforces nothing
- **WHEN** the subscription status has not been populated
- **THEN** no subscription policy is enforced

_Note: Scheduled transitions in institutional timezones (BR-NEW-01) and admin warnings/notifications in AC-F70-01 are F-70 work not yet built; only request-time enforcement ships._
_Source: `docs/clario_mvp_feature_specification5.md` §F-70 · FR-243 · AC-F70-01, AC-F70-02 · BR-NEW-01, OD-06 · code: `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-244] Data preservation and billing access during restriction
The system SHALL preserve academic data and audit records during `GRACE_PERIOD`
or `EXPIRED` states, keep reads and data export available, and always allow an
Institutional Admin to reach billing, renewal and data-export routes.

#### Scenario: Reads and export survive expiry (AC-F70-02)
- **WHEN** the subscription is `EXPIRED`
- **THEN** read requests and data export still succeed while writes are blocked

#### Scenario: Institutional Admin can always renew
- **WHEN** an Institutional Admin in an expired institution calls a billing, renewal or data-export route
- **THEN** the request is allowed so renewal can complete

_Source: `docs/clario_mvp_feature_specification5.md` §F-70 · FR-244 · AC-F70-02 · NFR-BKP · code: `backend/src/modules/access-control/pep.policy.ts`_

### Requirement: [FR-245] Policy driven by configuration
The system SHALL classify billing/renewal and confidential routes from
configuration rather than per-route policy code.

#### Scenario: Configured billing routes stay exempt
- **WHEN** the policy options define the billing path segments
- **THEN** an Institutional Admin's matching paths are exempt from the write block without changing enforcement code

_Note: The billing/confidential carve-outs are configurable, but a full OD-06 policy matrix (per-status permission sets) is not implemented; write-method classification is fixed._
_Source: `docs/clario_mvp_feature_specification5.md` §F-70 · FR-245 · OD-06, GAP-10 · code: `backend/src/modules/access-control/pep.types.ts`, `pep.policy.ts`_
