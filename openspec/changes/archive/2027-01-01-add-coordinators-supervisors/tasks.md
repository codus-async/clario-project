# Tasks — add-coordinators-supervisors

## 1. Contracts and boundary
- [x] 1.1 Shared DTOs: coordinator appointment/list, appoint + revoke requests, supervisor record/list, create + update requests (FR-049–FR-055)
- [x] 1.2 Backend schemas: strict snake_case bodies/queries; permitted-programmes field rejected, tags/title bounded, PATCH at-least-one-field
- [x] 1.3 Audit codes `COORDINATOR_APPOINTED`, `COORDINATOR_APPOINTMENT_REVOKED`, `SUPERVISOR_RECORD_CREATED`, `SUPERVISOR_RECORD_UPDATED`; `COORDINATOR_APPOINTMENT_NOTIFICATION` outbox event + template (FR-051); PEP classification pinned for both prefixes

## 2. Service and HTTP
- [x] 2.1 Appointment create under lifecycle lock: ACTIVE non-student user + ACTIVE programme + UPCOMING/ACTIVE session in-tenant, duplicate ACTIVE user+pair rejected, multiple coordinators per pair allowed
- [x] 2.2 Auto-grant Coordinator (reactivate archived row) + sticky `mfa_required`; new grant/flag revokes target sessions incl. self-appointment; notification via outbox; audit in-transaction
- [x] 2.3 Revoke: archive + reason, bound sessions revoked immediately (`SCOPE_REVOKED`), role retained, idempotent re-revoke, cross-tenant 404; list filters + cursor pagination
- [x] 2.4 Supervisor create/PATCH: one record per user, ACTIVE staff only, ACTIVE department, auto-grant/re-grant Supervisor, INACTIVE keeps role, unchanged PATCH no-op; list filters + cursor pagination
- [x] 2.5 Controller/routes: IA gate, five Module B routes wired in composition root

## 3. Tests and verification
- [x] 3.1 Unit: boundary schemas, controller IA gate, PEP classification, appointment notification template
- [x] 3.2 Integration (testcontainers): AC-F15-01 appoint/grant/MFA/audit/notification, duplicate vs multi-coordinator vs multi-pair, student/invited/deactivated + archived programme + CLOSED session + cross-tenant refs, self-appointment revocation, revoke-immediate bound-session-only + role retained + idempotent, AC-F16-01 create/grant, duplicate record, INACTIVE/F-14-removal/reactivation re-grant, list filters/pagination, cross-tenant 404s
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke on built dist: appoint → coordinator login/MFA → scoped context → cross-scope denial → revoke → denied; supervisor create/patch/list; archive change
