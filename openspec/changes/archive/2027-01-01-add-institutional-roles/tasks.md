# Tasks — add-institutional-roles

## 1. Contracts and boundary
- [x] 1.1 Shared DTOs: institutional role set + replace-roles request (FR-045, FR-046)
- [x] 1.2 Backend body schema: strict `{ roles }`, non-empty, duplicates/PLATFORM_ADMIN/STUDENT-mixing rejected
- [x] 1.3 `INSTITUTIONAL_USER_ROLES_UPDATED` audit code (F-82, BR-28); PEP classification pinned for `/users/{id}/roles`

## 2. Service and HTTP
- [x] 2.1 Full-replacement diff under lifecycle lock; actor IA re-check; INVITED allowed, DEACTIVATED rejected, cross-tenant 404
- [x] 2.2 Revoke = ARCHIVED + revoked_at; re-assign reactivates same row; MFA flag set on IA/Coordinator grant, sticky on revoke (FR-048)
- [x] 2.3 Guards: self-IA removal, last-active-IA demotion (race-safe), coordinator removal vs active appointments, supervisor removal vs non-INACTIVE record
- [x] 2.4 Session revocation (DB + Redis) on any removal or MFA-mandatory grant (FR-227); unchanged set is a no-op; before/after audit in-transaction
- [x] 2.5 Controller/route: IA gate, `PUT /institution/users/{user_id}/roles` → 200 user wire shape

## 3. Tests and verification
- [x] 3.1 Unit: body schema, controller IA gate, PEP classification + IA+Supervisor confidential denial + active-role header claim (FR-047)
- [x] 3.2 Integration (testcontainers): AC-F14-01 multi-role, AC-F14-02 exclusivity both directions, AC-F14-03 MFA set + sticky, re-assign reactivates row, self/last-IA blocks incl. concurrency, coordinator/supervisor guards, INVITED/DEACTIVATED, cross-tenant, audit diff, live-session revocation
- [x] 3.3 CI order: shared build, typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke on built dist: valid-path role changes end-to-end; archive change
