# Subscription Plans Specification

## Purpose

Behavioral index for platform subscription plan management (Clario F-02):
creating plans priced in NGN integer kobo, listing the plan directory with
subscribed institution counts, updating plans for future selections, and
retiring plans by archive rather than delete. The normative requirements and
acceptance criteria live in `/docs`; this file records only what shipped and
points back by ID.

## Requirements

### Requirement: [FR-007] Create a subscription plan priced in NGN kobo
The system SHALL let a Platform Admin create a subscription plan with a name,
code, description, billing interval, price in NGN integer kobo, maximum active
user capacity, and initial status (`DRAFT` or `ACTIVE`), enforcing unique name
and code and the schema bounds. `ARCHIVED` is reachable only through the update
endpoint.

#### Scenario: Create an annual plan at NGN 2,500,000.00 (AC-F02-01)
- **WHEN** a verified Platform Admin creates a plan priced `NGN 2,500,000.00`, interval `ANNUAL`, max users `5000`, status `ACTIVE`
- **THEN** the plan is stored with `price_kobo = 250000000`, status `ACTIVE`, and a `PLAN_CREATED` audit entry is written in the same transaction

#### Scenario: Plan validation bounds rejected at the boundary (FR-007)
- **WHEN** `price_kobo` is non-integer or negative, `max_user_capacity` is outside 1–5000, the interval is unknown, or `plan_code`/`plan_name` violate the length bounds
- **THEN** the request is rejected with `400 VALIDATION_ERROR` and field errors

#### Scenario: Duplicate plan code or name rejected (FR-007)
- **WHEN** the plan code already exists under any casing (CITEXT) or the plan name already exists
- **THEN** the request is rejected with `400 VALIDATION_ERROR` and a `plan_code` or `plan_name` field error

#### Scenario: Create defaults to DRAFT (FR-007)
- **WHEN** a plan is created without an explicit status
- **THEN** it is stored as `DRAFT` and is not yet selectable for new subscriptions

#### Scenario: Create cannot start archived (FR-007)
- **WHEN** a plan is created with `status = ARCHIVED`
- **THEN** the request is rejected with `400 VALIDATION_ERROR`

#### Scenario: Plan directory lists every plan with its subscribed count (F-02)
- **WHEN** a Platform Admin lists plans
- **THEN** every plan (`DRAFT`, `ACTIVE`, `ARCHIVED`) is returned with its configured fields and `subscribed_institutions_count` (or `0` when none)

_Source: `docs/clario_mvp_feature_specification1.md` §F-02 · FR-007 · AC-F02-01 · BR-29 · code: `backend/src/modules/billing`_

### Requirement: [FR-008] Update plans for future subscriptions only
The system SHALL let a Platform Admin update a plan's description, status or
pricing for future selections while preserving the contracted price and capacity
of currently active institutional subscriptions until their next renewal cycle.

#### Scenario: Plan fields update and are audited (FR-008, BR-28)
- **WHEN** a Platform Admin patches price, description, capacity or status
- **THEN** the plan row changes, the previous and resulting values are recorded in a `PLAN_UPDATED` audit entry, and no `institutional_subscriptions` row is modified

#### Scenario: Contracted terms are preserved (FR-008)
- **WHEN** an active subscription references the plan and the plan price or capacity changes
- **THEN** the subscription's stored `contracted_price_kobo` and `contracted_max_users` remain unchanged

#### Scenario: Unknown plan (FR-008)
- **WHEN** the patch addresses a `plan_id` that does not exist
- **THEN** the request is rejected with `404 RESOURCE_NOT_FOUND`

_Source: `docs/clario_mvp_feature_specification1.md` §F-02 · FR-008 · BR-28 · code: `backend/src/modules/billing`_

### Requirement: [FR-009] Plans are archived, never deleted
The system SHALL prevent deletion of a subscription plan and SHALL retire a
plan only by setting `status = ARCHIVED`, hiding it from new subscription
selection while leaving existing subscriptions unaffected.

#### Scenario: Archiving a plan in use (AC-F02-02)
- **WHEN** a Platform Admin archives an `ACTIVE` plan that an institution is subscribed to
- **THEN** the plan becomes `ARCHIVED` (not selectable for new subscriptions), a `PLAN_ARCHIVED` audit entry is written, and the institution's subscription row is unchanged

#### Scenario: No delete route (FR-009, DAT-01)
- **WHEN** a client attempts to delete a plan
- **THEN** no destructive endpoint exists; the only retirement path is an update to `ARCHIVED`

_Source: `docs/clario_mvp_feature_specification1.md` §F-02 · FR-009 · AC-F02-02 · DAT-01 · code: `backend/src/modules/billing`_
