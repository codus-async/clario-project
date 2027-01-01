# Tasks — add-institutional-users

## 1. Contracts and classification
- [x] 1.1 Shared DTOs + Zod schemas for institutional users/recovery (FR-038–FR-044)
- [x] 1.2 Audit codes for user lifecycle mutations (F-82, BR-28)
- [x] 1.3 PEP explicit non-confidential classification for `/institution/users` (F-18)
- [x] 1.4 `INSTITUTIONAL_USER_INVITATION` outbox event + email template (F-71)

## 2. Service and HTTP
- [x] 2.1 Directory: search/status/role/department filters, cursor pagination (F-13 §D)
- [x] 2.2 Create INVITED user + initial roles + invitation, capacity gate (FR-038–FR-040, AC-F13-01/03)
- [x] 2.3 Profile/department/guardian-consent update (FR-041, FR-042)
- [x] 2.4 Deactivate with session revocation, self/last-IA blocks (FR-043, AC-F13-02)
- [x] 2.5 Recovery assist: reset email / clear lockout / resend invite (FR-044)

## 3. Tests and verification
- [x] 3.1 Unit: schemas, serializer, controller IA gate, PEP classification, outbox template
- [x] 3.2 Integration (testcontainers): AC-F13-01…03, capacity boundary + concurrency, duplicates, deactivation kills session, cross-tenant denial, audit
- [x] 3.3 CI order: shared build, typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke on built dist: IA session → user lifecycle endpoints → non-IA/pre-MFA denial; archive change
