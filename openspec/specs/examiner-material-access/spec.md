# Examiner Material Access Specification

## Purpose

Behavioral index for Slice 6 Step 3 (F-50): examiner assigned
projects, examination package and final-document download under
blindness. Normative requirements live in `/docs`; this file
records only what shipped and points back by ID.

## Requirements

### Requirement: [FR-169] Examiner workspace lists assigned projects
The system SHALL list only projects where the session examiner
holds an ACTIVE appointment, filterable by programme, academic
session, defence date and the examiner's own assessment status,
with defence schedule and final-document availability.

#### Scenario: Examiner views assigned projects (AC-F50-01)
- **WHEN** an appointed examiner opens the examiner workspace
- **THEN** only their ACTIVE-appointment projects appear, with
  roster, defence schedule and own assessment status

_Source: `docs/consolidated_functional_requirements.md` FR-169 · code: `backend/src/modules/workspace/examiner-material.service.ts`_

### Requirement: [FR-170] Examination package for an assigned project
The system SHALL grant an ACTIVE-appointment examiner read-only
access to the approved title/abstract, student/group roster, the
approved final version (FR-107 examination document, downloadable
via F-77), the defence schedule and the examiner document/defence
rubric.

#### Scenario: Downloading the final document (AC-F50-01)
- **WHEN** the examiner downloads the package's final document
- **THEN** F-77 re-checks the ACTIVE appointment and the
  approved-final-version identity, streams the bytes and audits
  the granted download

_Source: `docs/consolidated_functional_requirements.md` FR-170 · code: `backend/src/modules/workspace/examiner-material.service.ts`, `backend/src/modules/workspace/document.service.ts`_

### Requirement: [FR-171] Blindness and read-only boundary
The system SHALL NOT expose supervisor or co-examiner scores,
late penalties, intermediate milestone material or supervisory
feedback/discussions to an examiner, before or after their own
submission, and SHALL provide no submission-modification route.
Unassigned or removed examiners SHALL be denied 403; IA/PA SHALL
be denied on the confidential prefix.

#### Scenario: No supervisory material exposed (AC-F50-02, AC-F77-03)
- **WHEN** an appointed examiner views the package or attempts to
  download an intermediate draft or feedback attachment
- **THEN** no score/penalty/feedback field serialises and the
  download is denied and audited

#### Scenario: Revoked examiner loses access (AC-F50-03)
- **WHEN** a removed examiner requests the package or document
- **THEN** access is denied 403 immediately

_Source: `docs/consolidated_functional_requirements.md` FR-171 · code: `backend/src/modules/workspace/examiner-material.serializer.ts`, `backend/src/modules/coordinator/project-access.ts`_
