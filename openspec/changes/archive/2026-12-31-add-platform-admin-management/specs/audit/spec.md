# Audit Specification — Delta for add-platform-admin-management

## ADDED Requirements

### Requirement: [FR-281] Platform-admin lifecycle actions are audited
The system SHALL record `PLATFORM_ADMIN_BOOTSTRAPPED`,
`PLATFORM_ADMIN_INVITED` and `PLATFORM_ADMIN_DEACTIVATED` entries through the
append-only audit writer (F-82), in the same transaction as the mutation,
on the platform hash chain (`institution_id` NULL).

#### Scenario: Invite and deactivate leave audit entries (BR-28)
- **WHEN** a platform admin is invited or deactivated
- **THEN** an audit row with the actor, target user and resulting account status exists and its hash links to the platform chain tip

_Source: `docs/clario_mvp_feature_specification1.md` §F-05 · FR-281 · BR-28 · code: `backend/src/infrastructure/audit/audit-writer.ts`_
