# Audit Specification — Delta for add-institutional-account-management

## ADDED Requirements

### Requirement: [FR-281] Administrators can review an institution's activity log
The system SHALL record the administrative actions defined by the F-01
endpoints — tenant creation, metadata updates, status changes and
archive-export initiations — as immutable audit entries bound to the affected
institution, with the acting user, action, target, previous and new values,
justification where required, and outcome, so an Institutional Admin can review
them and Platform Admins can review them for support and compliance.

#### Scenario: Institutional activity is recorded tamper-evidently
- **WHEN** a Platform Admin creates an institution, updates its metadata, changes its status or initiates an export
- **THEN** an audit entry bound to that institution records the actor, action, target, before/after values, justification where applicable, and outcome

#### Scenario: Audit entries are immutable
- **WHEN** code or an actor attempts to update or delete a recorded audit entry
- **THEN** the database rejects the operation as a tamper-protection violation

_Source: `docs/clario_mvp_feature_specification5.md` §F-82 · FR-281 · F-82, NFR-AUD · code: `backend/src/infrastructure/audit/audit-log.ts`_
