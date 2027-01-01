# Tasks — add-institution-structure

## 1. Contracts and classification
- [x] 1.1 Shared DTOs + Zod schemas for faculty/department/programme/session/timezone (FR-025–FR-037)
- [x] 1.2 Audit codes for structure mutations (F-82, BR-28)
- [x] 1.3 PEP explicit non-confidential classification for new `/institution/*` routes (F-18)

## 2. Service and HTTP
- [x] 2.1 Profile + timezone (FR-036), own tenant from session only
- [x] 2.2 Faculties CRUD/archive guard (FR-025–FR-027, AC-F09-01…03)
- [x] 2.3 Departments CRUD/reassign/archive guard (FR-028–FR-030, AC-F10-01/02)
- [x] 2.4 Programmes CRUD, derived faculty, archive guards (FR-031–FR-033, AC-F11-01/02)
- [x] 2.5 Academic sessions + status transitions (FR-034–FR-037, AC-F12-01/02)

## 3. Tests and verification
- [x] 3.1 Unit: schemas, serializer, PEP classification
- [x] 3.2 Integration (testcontainers): valid-path writes for every endpoint, uniqueness, archive guards, session lifecycle, cross-tenant denial, audit
- [x] 3.3 CI order: shared build, typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness
- [x] 3.4 HTTP smoke: bootstrap PA → institution → IA activate/MFA → structure chain → cross-tenant + non-IA denial; archive change
