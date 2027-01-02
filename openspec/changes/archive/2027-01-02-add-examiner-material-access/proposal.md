## Why

Slice 6 Step 3 (F-50): appointed examiners need their assigned
projects and the examination package (final document, defence
schedule, rubric) without seeing supervisor/co-examiner scores,
penalties or supervisory feedback. All 20 Slice 6 defaults
approved 2027-01-02 (examiner blindness decision 12,
UNDER_EXAMINATION on first appointment decision 13 — already
landed Step 1).

## What Changes

- `GET /examiner/projects` — ACTIVE appointments only, filterable
  by programme/session/defence date/own assessment status
  (FR-169); `GET /examiner/projects/{project_id}/package` —
  approved title/abstract, roster, approved final version
  (FR-107, null until approval), defence schedule, examiner-facing
  rubric subset (FR-170). PEP-confidential `/examiner` prefix
  (classified Slice 4 Step 0), IA/PA denied.
- Blindness (FR-171/BR-17, stricter than pre-submit): supervisor
  and co-examiner scores, late penalties, supervisory
  feedback/discussions and the supervisor rubric never serialise,
  before or after own submission; strict shared DTOs pin it.
- F-77 download gains the examiner relationship (opt-in in
  project access, ACTIVE appointment + BR-16 backstop): only the
  approved-final-version object; interim/feedback/shared/earlier
  final versions denied (AC-F77-03); coordinator metadata-only
  unchanged; granted + denied downloads audited (FR-268).
- Unassigned/removed examiner in-tenant 403
  OUT_OF_ASSIGNMENT_SCOPE (AC-F48-02/AC-F50-03); cross-tenant 404.
- No schema changes; read-only, no outbox.

## Impact

- New: examiner-material service/schemas/types/serializer, shared
  examination DTOs, tests.
- Modified: project access (opt-in examiner relationship),
  document download gate, assessment-structure examiner subset,
  workspace controller/routes/dependencies, app mounting, PEP
  test pins, AGENTS.md note.
