# Audit Specification

## Purpose

Behavioral index for the append-only audit log (F-82) as enforced by the
PostgreSQL schema. Tamper resistance, revoked mutation grants and the
per-institution hash chain ship at the database layer; the application-side
writer that records administrative and academic actions does not exist yet. The
normative requirements and acceptance criteria live in `/docs`; this file
records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-282] Audit records are tamper-resistant
The system SHALL reject any update or deletion of a recorded audit entry,
including from privileged roles, and SHALL chain each entry to its predecessor.

#### Scenario: Audit mutation is rejected (AC-F82-02)
- **WHEN** any actor attempts to update or delete an existing audit entry
- **THEN** the database raises `TAMPER_PROTECTION_VIOLATION` and preserves the original row

#### Scenario: Application role cannot mutate the audit log
- **WHEN** `clario_app_role` attempts an update or delete on `audit_logs`
- **THEN** the statement is denied because the mutation grants are revoked

#### Scenario: Entries form a per-institution hash chain
- **WHEN** audit entries are inserted for an institution
- **THEN** each row's `previous_row_hash` links to the prior entry and its `row_integrity_hash` covers the row contents

_Note: The F-82 capture writer (AC-F82-01) and the audit-view API (AC-F82-03) are not implemented; PEP denials are currently logged as structured warnings until the writer lands._
_Source: `docs/clario_mvp_feature_specification5.md` §F-82 · FR-282 · AC-F82-02 · NFR-AUD · code: `docs/clario_mvp_schema.sql`, `backend/src/tests/infrastructure/database/tenant-isolation.test.ts`_
