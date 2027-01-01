# Institution Structure Specification (delta)

## Requirements

### Requirement: [FR-033] Programme archive guard covers ACTIVE-session cohort registrations
Archiving a programme SHALL be blocked by cohort registrations in
ACTIVE academic sessions even when the registrations are unallocated
(no project yet) and every coordinator appointment has been revoked,
in addition to the existing active-appointment and active-session
project guards. Registrations in UPCOMING sessions SHALL NOT block
archiving (plan Step 6).

#### Scenario: Unallocated ACTIVE-session cohort blocks archive (AC-F11-02 shape)
- **WHEN** an IA archives a programme whose only academic records are
  unallocated cohort registrations in an ACTIVE session
- **THEN** the archive is rejected; the same registrations in an
  UPCOMING session do not block it

_Source: `docs/consolidated_functional_requirements.md` FR-033 · AC-F11-02 · code: `backend/src/modules/institution/institution.service.ts`_
