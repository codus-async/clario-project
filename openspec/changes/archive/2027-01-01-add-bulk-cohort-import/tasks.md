# Tasks — add-bulk-cohort-import

## 1. Contracts and boundary
- [x] 1.1 Shared DTOs: bulk cohort caps/columns + report schema (existing/new classification, capacity for new users) in `coordinator-projects.ts`
- [x] 1.2 Extract shared CSV decode/header/boolean helpers + generic upload boundary to `infrastructure/csv-import/`; F-13 parser/upload refactored onto them, behaviour unchanged
- [x] 1.3 Cohort CSV parser (scope/department/roles columns rejected explicitly, BR-03) + wire schemas (`dry_run` query flag, row shape identical to new-student registration) + report serializer

## 2. Bulk cohort service (F-19)
- [x] 2.1 Whole-file validation: shape, guardian consistency (FR-041), in-file duplicates, identity matching (existing STUDENT / mismatch / deactivated / non-student / foreign email), in-cohort duplicates (FR-060), capacity for new users only (FR-039), all under lifecycle lock; dry-run/rejected write nothing
- [x] 2.2 Atomic success: new INVITED users + STUDENT roles + registrations + invitation/cohort-notification outbox + one batch audit (counts/IDs only)
- [x] 2.3 Wiring: controller (200 preview / 201 import / 400 `import_report` extension) + route under PEP-confidential `/coordinator` prefix; write guard on dry-run too; AGENTS.md note

## 3. Tests and verification
- [x] 3.1 Unit: cohort CSV decoding (headers, scope-column rejection, boolean/guardian cells, row cap, no cell echo), `dry_run` query; F-13 parser/upload regression
- [x] 3.2 Integration (testcontainers): mixed existing+new import (audit/outbox/capacity), dry-run writes nothing, rejected import writes nothing, identity-mismatch/deactivated/non-student/foreign rows, guardian consistency, capacity boundary counting new users only, closed/archived/revoked denial, same student in another cohort
- [x] 3.3 CI order: shared build, workspace typecheck, client lint, backend + client build, full backend suite via local PG16/Redis harness (793 baseline + 15 new = 808, all green)
- [x] 3.4 HTTP smoke on built dist: dry-run writes nothing, rejected import writes nothing, oversized file, duplicate rows, capacity boundary, closed-session denial, IA PEP denial
- [x] 3.5 Archive openspec change after verification
