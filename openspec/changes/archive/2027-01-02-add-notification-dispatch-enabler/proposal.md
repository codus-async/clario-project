# Why

Slice 7 Step 0 (F-72/F-73 core): the academic lifecycle is complete
but in-app notifications are unbuilt — `in_app_notifications` and
`notification_dispatch_jobs` exist with zero producers, and email
delivery status is not ledgered (FR-249). This step teaches the
outbox relay a second channel so Steps 1–4 (notification centre API,
persisted retry/dead-letter, Brevo transport, completeness sweep)
build on persisted records. All Slice 7 defaults approved
2027-01-02; Brevo (Step 3) and Paystack (later slice) are not in
this step.

# What Changes

- Explicit per-event-type channel classification registry covering
  all 34 existing outbox types: 29 in-app+email, subscription
  billing email-only, 4 credential types credential-email-only.
  Unknown types default email-only (decision 3, default-deny);
  adding an event type fails compilation until classified.
- The relay resolves the payload email to a user (globally unique,
  decision 2; unresolvable/ambiguous/cross-institution stays
  email-only, never guessed) and, in the same transaction that
  marks the outbox row processed, inserts the in-app notification
  (title/body from the same summary render as the email, decision
  5; title truncated 200, deep link 300, FR-248 on both channels)
  and per-channel dispatch-ledger rows keyed
  `(source_event_id, recipient, channel)` (FR-257).
- Email send behaviour and idempotency unchanged; the sender now
  returns the provider message id, ledgered on the EMAIL dispatch
  row (FR-249). A failed attempt is ledgered `RETRY_SCHEDULED`
  after the claim transaction rolls back; in-process backoff is
  unchanged (persisted retry scheduling is Step 2).
- Credential renders are never copied into the ledger payload and
  never become in-app rows. No per-notification audit (decision
  13), no historical backfill (decision 19), zero schema changes
  (decision 4: no RLS — the recipient pin is the boundary).

# Non-goals

Notification centre read API (Step 1), persisted retry/dead-letter
and operations view (Step 2), real email transport (Step 3, Brevo),
F-74/F-75 completeness sweep (Step 4), producer payload changes,
payments, preferences/opt-out.

# Impact

- New: `notification-channels.ts` registry, `notification-dispatch.ts`
  plan + Prisma writer, unit + integration tests.
- Modified: outbox relay (writer inside claim transaction, failure
  ledgering), email sender result type, template renderer deep-link
  path, event-type catalogue, AGENTS.md note.
- Unresolvable recipients get no ledger row: `recipient_user_id` is
  NOT NULL on both tables and this step is zero-schema.
