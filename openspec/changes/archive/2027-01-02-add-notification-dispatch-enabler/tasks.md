# Tasks

- [x] Channel classification registry covering all 34 outbox types, unknown default email-only (FR-250/FR-253)
- [x] Relay resolves payload email to user; unresolvable stays email-only, never guessed
- [x] In-app row + per-channel dispatch rows in the claim transaction, FR-257 idempotency keys
- [x] Title/body from the email summary render; title 200 / deep link 300 truncation; no confidential content (FR-248)
- [x] Provider message id and failed attempts ledgered; email behaviour/idempotency unchanged (FR-249)
- [x] Credential events never in-app, seeded-token test; concurrent-relay exactly-one test
- [x] Notification failure never rolls back the academic transaction, pinned by test (FR-247/FR-254)
- [x] Verification, dist smoke
- [x] AGENTS.md note, openspec archive
