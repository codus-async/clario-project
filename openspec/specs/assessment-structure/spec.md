# Assessment Structure Specification

## Purpose

Behavioral index for Slice 6 Step 0 (F-51): coordinator
configuration of the assessment structure that examination and
supervisor assessment score against. Normative requirements live
in `/docs`; this file records only what shipped and points back
by ID.

## Requirements

### Requirement: [FR-172] Coordinator configures the assessment structure
The system SHALL allow the coordinator of scope to read and fully
replace the assessment structure for their Programme+Session
(supervisor/document/defence maxima, criteria, pass mark, grade
bands, consolidation, rounding, optional supervisor due date),
with an unconfigured scope defaulting to 30/40/30 = 100, pass 45.

#### Scenario: Default structure (AC-F51-01)
- **WHEN** a coordinator opens assessment-structure configuration
- **THEN** the supervisor component defaults to 30 marks and the
  structure can be saved with criteria, pass mark and arithmetic
  mean consolidation, logging an audit entry

_Source: `docs/consolidated_functional_requirements.md` FR-172 · code: `backend/src/modules/workspace/assessment-structure.service.ts`_

### Requirement: [FR-173] Component maxima sum to the total
The system SHALL reject a structure whose supervisor + examiner
document + examiner defence maxima do not sum exactly to the
total maximum marks.

_Source: `docs/consolidated_functional_requirements.md` FR-173 · code: `shared/src/schemas/assessment-structure.ts`_

### Requirement: [FR-174] Criteria sum to the component allocation
The system SHALL allow grading criteria (title, guidance, max
marks > 0) per component and SHALL reject criteria whose marks do
not sum exactly to the component allocation.

#### Scenario: Mismatched criterion total (AC-F51-02)
- **WHEN** document criteria total 35 against a 40-mark component
- **THEN** the configuration is rejected with a validation error

_Source: `docs/consolidated_functional_requirements.md` FR-174 · code: `shared/src/schemas/assessment-structure.ts`_

### Requirement: [FR-175] Pass mark and grade scale
The system SHALL allow configuring the pass mark threshold and
letter grade bands tiling [0, total] without gaps, overlaps or a
band straddling the pass mark, with consistent PASS/FAIL outcomes.

_Source: `docs/consolidated_functional_requirements.md` FR-175 · code: `shared/src/schemas/assessment-structure.ts`_

### Requirement: [FR-176] Consolidation method and rounding
The system SHALL allow configuring the examiner-score
consolidation method and final rounding mode, accepting
ARITHMETIC_MEAN only until weighted-panel/coordinator-resolved
consolidation is implemented (decision 15).

_Source: `docs/consolidated_functional_requirements.md` FR-176 · code: `shared/src/schemas/assessment-structure.ts`_

### Requirement: [FR-177] Structure locks once assessments are submitted
The system SHALL lock the assessment structure against structural
modification once any supervisor or examiner assessment in scope
is formally submitted, materialising `is_locked`.

#### Scenario: Locked structure (AC-F51-03)
- **WHEN** an assessment has been submitted and the coordinator
  attempts to alter criterion or component marks
- **THEN** the modification is blocked with a 409 conflict

_Source: `docs/consolidated_functional_requirements.md` FR-177 · code: `backend/src/modules/workspace/assessment-structure.service.ts`_
