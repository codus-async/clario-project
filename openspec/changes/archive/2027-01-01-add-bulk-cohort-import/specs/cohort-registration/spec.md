# Cohort Registration Specification (delta)

## MODIFIED Requirements

### Requirement: [FR-059] Register existing or new students into the appointed cohort
The system SHALL allow a Project Coordinator to register students into
exactly their appointed (Programme, Academic Session) cohort singly or by
bulk CSV import (`POST /coordinator/students/bulk-import`, documented REST
deviation): a row whose email and matriculation number match the same
existing STUDENT user of the institution registers that user (INVITED
allowed, DEACTIVATED rejected, no capacity consumed, identity fields in
the file not applied), a row matching nobody creates the INVITED STUDENT
user under the institution capacity gate with global email uniqueness and
an invitation outbox event, and email/matriculation identity mismatches
are per-row errors; the import SHALL be atomic with a dry-run preview and
a per-row error report that never echoes cell values (2 MiB / 1,000-row
caps, mirroring F-13), dry-run and rejected imports writing nothing;
programme/session/tenant SHALL never be accepted from path, body or CSV
columns (BR-03).

#### Scenario: Bulk cohort import
- **WHEN** a coordinator uploads a valid cohort CSV (mixed existing and
  new students) after a dry-run preview
- **THEN** all students are registered awaiting topic/allocation in one
  transaction, new students are invited, every registered student is
  notified, and one batch audit record carries counts and IDs only

_Source: `docs/consolidated_functional_requirements.md` FR-059, FR-039, FR-041 · BR-03, OD-22 · code: `backend/src/modules/coordinator/cohort-student.service.ts`, `backend/src/modules/coordinator/cohort-student-import.csv.ts`_
