# Notification Generation and Dispatch Enabler Specification

## Purpose

Behavioral index for Slice 7 Step 0 (F-72/F-73 core): the outbox
relay generates in-app notifications and per-channel dispatch-ledger
rows alongside the existing email dispatch. Normative requirements
live in `/docs`; this file records only what shipped and points back
by ID.

_Note: generation/dispatch only. The notification centre read API
(FR-251) is Step 1, persisted retry/dead-letter (FR-255/FR-256) is
Step 2, and the real email transport is Step 3; none has shipped
yet._

## Requirements

### Requirement: [FR-250/FR-253] Classified dual-channel generation
The system SHALL classify every outbox event type explicitly as
in-app+email, email-only, or credential-email-only, defaulting
unknown types to email-only, and SHALL persist an in-app
notification for each resolved recipient of an in-app-eligible
event in the same transaction that marks the outbox row processed.

#### Scenario: Credential event dispatched
- **WHEN** a password-reset or invitation event is relayed
- **THEN** the email is sent and no in-app row is created

_Source: `docs/consolidated_functional_requirements.md` FR-250/FR-253 · code: `backend/src/infrastructure/outbox/notification-channels.ts`_

### Requirement: [FR-248] Summary-only content on both channels
The system SHALL derive the in-app title/body from the same summary
render as the email, truncating the title to 200 and the deep link
to 300 characters deterministically, and SHALL never persist
confidential content or a credential render in an in-app row or a
dispatch-ledger payload.

#### Scenario: Seeded confidential content in a payload
- **WHEN** an event payload carries confidential text beyond the
  summary fields
- **THEN** neither the email, the in-app row, nor the ledger rows
  contain it

_Source: `docs/consolidated_functional_requirements.md` FR-248 · code: `backend/src/infrastructure/outbox/notification-dispatch.ts`_

### Requirement: [FR-249/FR-257] Dispatch ledger with idempotency keys
The system SHALL write one dispatch-ledger row per channel keyed by
`(source_event_id, recipient, channel)`, recording the provider
message id on email success and the error on a failed attempt, so
concurrent or replayed relays create each channel's record exactly
once.

#### Scenario: Two relays race one event
- **WHEN** two relay instances dispatch the same pending event
  concurrently
- **THEN** exactly one email is sent, one in-app row exists, and
  two dispatch rows (EMAIL, IN_APP) are recorded

_Source: `docs/consolidated_functional_requirements.md` FR-249/FR-257 · code: `backend/src/infrastructure/outbox/notification-dispatch.ts`_

### Requirement: [FR-247/FR-254] Failure never rolls back the producer
The system SHALL dispatch notifications asynchronously after the
producing transaction commits, so a notification or email-provider
failure leaves the academic write intact and the event unprocessed
for retry.

#### Scenario: Provider failure after an academic write
- **WHEN** the email sender throws during relay of an event
  committed with an academic write
- **THEN** the academic write persists, the event stays
  unprocessed, and the failed attempt is ledgered

_Source: `docs/consolidated_functional_requirements.md` FR-247/FR-254 · code: `backend/src/infrastructure/outbox/outbox-relay.ts`_
