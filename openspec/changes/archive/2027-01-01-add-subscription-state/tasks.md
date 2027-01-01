# Tasks — add-subscription-state

## 1. Contracts and state machine
- [x] 1.1 Shared DTOs for subscription assignment/status/grace settings (FR-010–FR-017)
- [x] 1.2 Pure effective-state machine: timezone calendar-day grace (FR-016, AC-F04-01)
- [x] 1.3 Audit codes + `SUBSCRIPTION_STATUS_CHANGED` outbox event/renderer (BR-28, F-71)

## 2. Service and HTTP
- [x] 2.1 Platform list/assign/status/billing-profile/grace settings/override (FR-010, FR-012, FR-015, FR-017)
- [x] 2.2 Institution billing view/profile/select-plan, own-tenant only (FR-011–FR-013, AC-F03-02/03)
- [x] 2.3 Lazy reconciliation + worker expiry sweep (FR-016)
- [x] 2.4 PEP session state populated at login, refreshed per request (FR-243/FR-244)
- [x] 2.5 F-01 directory/detail subscription fields populated (FR-005)

## 3. Tests and verification
- [x] 3.1 Unit: state machine, schemas, serializer, PEP classification
- [x] 3.2 Integration (testcontainers): lifecycle, grace, capacity, cross-tenant denial, audit/outbox
- [x] 3.3 Shared build, typecheck, client lint, backend build, no-Docker suite
- [x] 3.4 HTTP smoke on local PostgreSQL 16 + Redis; archive change
