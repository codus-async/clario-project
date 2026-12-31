## Why

Prompt 2.1 delivers F-01 Institutional Account Management — the Platform Admin
tenant directory, creation with onboarding, status transitions (including
suspension) and archive-export initiation. No institution-management routes
exist, `/api/v1/platform/*` currently passes the PEP without any
`active_role = PLATFORM_ADMIN` enforcement (AC-F01-04 would fail), and the
application-side audit writer F-01 depends on (F-82) does not exist yet.

## What Changes

- Implement the six Module A institution endpoints under `/api/v1/platform/institutions`.
- Enforce `active_role = PLATFORM_ADMIN` for the whole `/api/v1/platform` surface in the PEP, before the MFA gate, so AC-F01-04 holds and a platform admin still gets the MFA challenge.
- Add the application-side audit writer (`writeAuditLog`): plain INSERT; the DB trigger owns the hash chain (FR-281/FR-282).
- Provision the initial Institutional Admin, invitation token and onboarding outbox event inside the create transaction (FR-002, AC-F01-01).
- Close the contract gap: add `RESOURCE_NOT_FOUND` (404) to the REST §1.3 catalogue and the backend error catalogue.
- Make F-01 subscription fields nullable until F-02/F-03 ship (FR-005/FR-023); do not fabricate plan data.
- Enforce the status transition matrix (FR-003) and session revocation on suspension (FR-004).

## Capabilities

### New Capabilities

- `institutions`: FR-001, FR-002, FR-003, FR-004, FR-005, FR-006, FR-023, FR-024

### Modified Capabilities

- `access-control`: FR-230 — platform-admin path requires `active_role = PLATFORM_ADMIN` (AC-F01-04)
- `audit`: FR-281 — application-side capture of administrative actions

## Non-goals

- F-02/F-03 plan and subscription management (subscription fields stay `null`)
- F-05 Platform Admin account management; F-08 academic-record blocking (already PEP-enforced)
- Generating, storing or delivering the archive itself (only initiation + outbox event)
- A full time-limited support-access session model beyond recording the reference, justification, audit and an expiring job payload
- Schema/migration changes (none required); client UI; new FR IDs

## Impact

- **Code:** new `backend/src/modules/platform/*` and `backend/src/infrastructure/audit/audit-log.ts`; `backend/src/modules/access-control/{pep.policy,pep.middleware}.ts`; `backend/src/errors/error-codes.ts`; `backend/src/app.ts`; `shared/src/enums/contracts.ts`; tests under `backend/src/tests/`
- **Baselines extended (cited, not duplicated):** `docs/consolidated_functional_requirements.md` (FR-001..006, 023, 024, 230, 281, 282), `docs/consolidated_acceptance_criteria.md` (AC-F01-01..04, AC-F08-01/02), `docs/clario_mvp_rest_and_openapi_contract_specification.md` §1.3/§3, `docs/clario_mvp_schema.sql`, `docs/clario_mvp_shared_contracts.ts`
- **Baseline updates required (decision D2/D9):** REST §1.3 gains `RESOURCE_NOT_FOUND`; shared contracts drop the draft `initialPlanId`/`activateImmediately` shape and make F-01 subscription fields nullable
- **No changes to:** database schema, migrations, generated Prisma client, client app
