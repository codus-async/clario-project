## MODIFIED Requirements

### Requirement: [FR-038] Institutional user creation with initial role
The system SHALL let an Institutional Admin create institutional users in
their own institution individually or by atomic bulk CSV import (full name,
email, institutional ID, optional primary department by code, one or more
initial institutional roles — never PLATFORM_ADMIN, STUDENT never mixed with
staff/admin roles), with a dry-run validation preview that writes nothing,
audited (BR-28).

#### Scenario: Valid CSV imported atomically (AC-F13-01)
- **WHEN** an Institutional Admin within capacity uploads a valid CSV
  (≤1,000 rows) to `POST /institution/users/bulk-import`
- **THEN** every user is created `INVITED` scoped to the institution with
  initial role assignments, one activation email per user is queued on the
  outbox, and one `INSTITUTIONAL_USERS_BULK_IMPORTED` audit entry records
  the batch in the same transaction

#### Scenario: Dry-run preview and atomic rejection
- **WHEN** the admin uploads with `?dry_run=true`, or confirms a file with
  any invalid row (duplicate email/ID, unknown or archived department code,
  incompatible roles, guardian inconsistency)
- **THEN** a per-row error report with physical line numbers is returned
  and no user, role, outbox or audit row is written

### Requirement: [FR-039] Subscription capacity gate
The system SHALL reject user creation or bulk import that would exceed the
institution's contracted user capacity or the 5,000-user MVP ceiling,
counting ACTIVE and INVITED users, race-safely under concurrent creates and
imports, with capacity assessed for the entire import batch.

#### Scenario: Batch capacity boundary (AC-F13-03)
- **WHEN** importing the whole file would exceed contracted capacity (or
  5,000 users), in dry-run or confirm mode
- **THEN** the batch is rejected with a capacity error in the report and
  nothing is imported
