# Tasks — add-institutional-account-management

Tasks are ordered and grouped by dependency. Each task names the AC IDs it
satisfies; a task is not done until its tests pass. Lint, typecheck and tests
are the verification gate (section 7).

## 0. Contract and error-catalogue alignment (prerequisite)

- [x] 0.1 Add `RESOURCE_NOT_FOUND` (404) to the REST §1.3 error catalogue in `docs/clario_mvp_rest_and_openapi_contract_specification.md` — D2. _Gates: FR-001, FR-003, FR-005, FR-006 (unknown-id 404)._
- [x] 0.2 Add `RESOURCE_NOT_FOUND` to `backend/src/errors/error-codes.ts` (`ERROR_CODES` + `ERROR_METADATA`: status 404, RFC 9457 `type`/`title`). _Gates: AC-F01-01..04 error envelope handling._
- [x] 0.3 Align `shared/src/enums/contracts.ts`: make `InstitutionTenantDto.subscriptionStatus`/`maxUserCapacity` nullable; reshape `CreateInstitutionRequestDto` to the REST payload (`initial_status`, no `initialPlanId`/`activateImmediately`); ensure `support_request_reference` in the export request type — D4/D9. Mirror the change in `docs/clario_mvp_shared_contracts.ts`. _Gates: FR-001, FR-005, FR-006._
- [x] 0.4 Rebuild shared contracts (`pnpm --filter @clario/shared-contracts build`) so downstream typecheck resolves. _Gates: build gate only._

## 1. Access-control gate (PEP)

- [x] 1.1 Add `evaluatePlatformAdminPath(context, path)` to `backend/src/modules/access-control/pep.policy.ts`, keyed on the existing `isPlatformAdminPath()`; return `403 OUT_OF_ASSIGNMENT_SCOPE` unless `activeRole === PLATFORM_ADMIN` — D1. _Gates: AC-F01-04._
- [x] 1.2 Call the new gate from `backend/src/modules/access-control/pep.middleware.ts` after the role-header gate and before the MFA gate, so a platform admin without MFA still gets `MFA_ENROLLMENT_REQUIRED` — D1. _Gates: AC-F01-04, SEC-06._
- [x] 1.3 Unit tests: non-platform (Institutional Admin, Coordinator) → 403 `OUT_OF_ASSIGNMENT_SCOPE`; platform admin without MFA → `MFA_ENROLLMENT_REQUIRED`; platform admin with MFA → passes. _Gates: AC-F01-04, AC-F66-02._

## 2. Audit writer

- [x] 2.1 Add `backend/src/infrastructure/audit/audit-log.ts` exporting `writeAuditLog(tx, input)` as a plain INSERT (actor, institution_id, action, target_type/id, before/after JSON, justification, outcome, ip) — never sequence/hash columns — D6. _Gates: FR-281._
- [x] 2.2 Define the action-code constants (`INSTITUTION_CREATED`, `INSTITUTION_METADATA_UPDATED`, `INSTITUTION_STATUS_CHANGED`, `INSTITUTION_ARCHIVE_EXPORT_REQUESTED`) — D6. _Gates: FR-281._
- [x] 2.3 Integration test: an inserted row gets a trigger-computed hash chain; UPDATE/DELETE is rejected by the tamper trigger. _Gates: FR-281._

## 3. Platform module — schemas and service foundation

- [x] 3.1 Create `backend/src/modules/platform/schemas/` with Zod schemas: create (`name` 2–150 (DB `VARCHAR(150)`), `code_slug` 2–20, `timezone_iana` via `ianaTimezoneSchema`, `primary_contact_*`), update (partial), status change (`target_status` enum excl. `TERMINATED`, `reason` 10–500 conditional), export (`support_request_reference`, `justification`), list query (reuse `cursorPaginationQuerySchema` + `search`/`status`) — D5/D8. _Gates: AC-F01-01, AC-F01-02, AC-F01-03, AC-F08-02._
- [x] 3.2 Create `backend/src/modules/platform/deps.ts` wiring Prisma + `withTenantTransaction` + audit writer + payload cipher. _Gates: FR-001._
- [x] 3.3 Implement the serialiser for `InstitutionTenantDto` (snake_case, nullable subscription fields, real active-user count) and the cursor meta (`next_cursor`/`has_more`/`limit`, `created_at DESC, id DESC`) — D4/D8. _Gates: FR-005._

## 4. Endpoint — create institution

- [x] 4.1 `createInstitution` service in one `withTenantTransaction` (platform GUCs): insert institution; bind new tenant id; insert invited `INSTITUTIONAL_ADMIN` user + role + onboarding outbox event (encrypted token envelope, 72h TTL); `writeAuditLog(INSTITUTION_CREATED)` — D3. _Gates: FR-001, FR-002, AC-F01-01._
- [x] 4.2 Map Prisma P2002 on `code_slug`/`LOWER(name)` to `400 VALIDATION_ERROR` field errors. _Gates: AC-F01-02._
- [x] 4.3 Route `POST /api/v1/platform/institutions` (201) with Zod validation + problem-details error mapping; wire into `app.ts`. _Gates: FR-001, AC-F01-01, AC-F01-02._
- [x] 4.4 Integration test with testcontainers: tenant + invited IA + role + outbox + audit all persisted atomically; duplicate code/name rejected case-insensitively; rollback on forced failure — also verifies D10's provisional `institutional_id_number`. _Gates: AC-F01-01, AC-F01-02._

## 5. Endpoints — read, update, status, export

- [x] 5.1 `GET /api/v1/platform/institutions` — list with search/status filter, cursor pagination, active-user counts. _Gates: FR-005._
- [x] 5.2 `GET /api/v1/platform/institutions/{institution_id}` — detail with metadata/structure counts only (no academic content); 404 on unknown id. _Gates: FR-005, FR-023, AC-F08-01._
- [x] 5.3 `PATCH /api/v1/platform/institutions/{institution_id}` — partial update, uniqueness excluding self, before/after audit; 404 unknown. _Gates: FR-001._
- [x] 5.4 `POST /api/v1/platform/institutions/{institution_id}/status` — transition matrix, conditional reason, `termination_initiated_at` stamp/clear, session revocation on `SUSPENDED`, audit prev/new; 404 unknown — D5. _Gates: FR-003, FR-004, AC-F01-03._
- [x] 5.5 `POST /api/v1/platform/institutions/{institution_id}/exports` — validate reference + justification, audit `INSTITUTION_ARCHIVE_EXPORT_REQUESTED`, outbox export event (24h expiry), `202` with `export_request_id`; 404 unknown — D7. _Gates: FR-006, FR-024, AC-F08-02._
- [x] 5.6 Route wiring + problem-details mapping for all five endpoints; register in `app.ts`. _Gates: FR-001, FR-003, FR-005, FR-006, FR-023, FR-024._
- [x] 5.7 Integration tests: list/detail/update/status/export happy paths and error cases (unknown id → 404, invalid transition → 400, missing reason → 400, missing reference → 400); suspension revokes sessions; export writes audit + outbox. _Gates: AC-F01-03, AC-F08-01, AC-F08-02, FR-005, FR-006._

## 6. Documentation sync

- [x] 6.1 Confirm REST §1.3/§3 and `database-schema.md`/`api-specification.md` (if present) match shipped behavior; route any new decision through `/record-decision`. _Gates: doc gate._
- [x] 6.2 Update `docs/04-specs/_index.md` equivalent (openspec change status) and `.ai/memory/current-progress.md` if those paths exist; otherwise update the change `tasks.md` status. _Gates: doc gate._

## 7. Verification and archive

- [x] 7.1 `pnpm --filter @clario/shared-contracts build` then `pnpm -r --if-present typecheck`. _Gates: build gate._
- [x] 7.2 Targeted vitest for the new module and PEP tests; then the no-Docker suite. _Gates: AC-F01-01..04, AC-F08-01/02._
- [x] 7.3 `/check verify` against AC-F01-01, AC-F01-02, AC-F01-03, AC-F01-04, AC-F08-01, AC-F08-02. _Gates: acceptance gate._
- [x] 7.4 `openspec validate add-institutional-account-management`, then `openspec sync`/archive once 7.1–7.3 pass; refresh `thoughts/ledgers/CONTINUITY_*.md`. _Gates: release gate._
