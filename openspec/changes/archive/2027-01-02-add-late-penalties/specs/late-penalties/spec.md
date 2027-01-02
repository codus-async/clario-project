# Late Penalties Specification

## Purpose

Behavioral index for Slice 5 Step 7 (F-44): late-penalty policy
configuration, automatic calculation on late submission, and
justified coordinator override/waiver. Normative requirements live
in `/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-148] Coordinator configures the penalty policy
The system SHALL allow the coordinator of scope to read and fully
replace the late-penalty rule for their Programme+Session
(enabled flag, grace buffer, calculation mode, rate, cap), with
an unconfigured scope defaulting to disabled/advisory zero.

_Source: `docs/consolidated_functional_requirements.md` FR-148 · code: `backend/src/modules/workspace/late-penalty.service.ts`_

### Requirement: [FR-149] Late submissions calculate a penalty
The system SHALL, in the submission transaction, record a penalty
for every late submission per the configured rule (grace applied
to penalty only, cap applied, exact NUMERIC(10,4) arithmetic;
disabled/unconfigured records zero), and SHALL NOT rewrite
existing penalties when the rule later changes.

#### Scenario: Automated calculation (AC-F44-01)
- **WHEN** a programme charges 2 marks/day capped at 10 and a student submits 3 penalty-days late
- **THEN** a 6.0000-mark penalty is recorded and displayed

_Source: `docs/consolidated_functional_requirements.md` FR-149 · code: `backend/src/modules/workspace/late-penalty-calculation.ts`_

### Requirement: [FR-150] Coordinator overrides or waives with justification
The system SHALL allow only the coordinator of scope to waive a
penalty completely or adjust it to a value between zero and the
calculated penalty, with a mandatory 10–1,000-char justification,
blocked after results publication and in closed sessions.

#### Scenario: Justified waiver (AC-F44-02)
- **WHEN** the coordinator waives a 6-mark penalty with a justification
- **THEN** the effective penalty becomes zero and the audit records previous value, new value, coordinator and justification

#### Scenario: Missing justification (AC-F44-03)
- **WHEN** an override is submitted without a justification
- **THEN** the override is rejected with a validation error

_Source: `docs/consolidated_functional_requirements.md` FR-150 · code: `backend/src/modules/workspace/late-penalty.service.ts`_

### Requirement: [FR-151] Policy changes and overrides are audited
The system SHALL audit every policy change and penalty override
with previous and resulting values (and the override
justification) in the same transaction.

_Source: `docs/consolidated_functional_requirements.md` FR-151 · code: `backend/src/modules/workspace/late-penalty.service.ts`_

### Requirement: [FR-152] Penalty and override status are displayed
The system SHALL expose the calculated/effective penalty and
override status (ACTIVE/OVERRIDDEN/WAIVED) on submission payloads
and notify project students of overrides by summary + deep link;
the effective penalty carries into F-58 consolidation later.

_Source: `docs/consolidated_functional_requirements.md` FR-152 · code: `backend/src/modules/workspace/submission.service.ts`_
