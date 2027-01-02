## Why

Slice 6 Step 1 (F-46–F-48): examination cannot start until examiners
are appointed independently of supervision. All 20 Slice 6 defaults
approved 2027-01-02 (examiner role + ACTIVE account decision 5,
panel required count gating decision 6, removal blocked after
submit decision 7, UNDER_EXAMINATION on first appointment
decision 13, CLOSED carve-out decision 20).

## What Changes

- `POST|GET /coordinator/examination-panels`,
  `POST /coordinator/projects/{id}/examiners`,
  `POST /coordinator/projects/assign-examiner` (bulk),
  `GET /coordinator/projects/{id}/examiners`,
  `DELETE /coordinator/projects/{id}/examiners/{appointment_id}` —
  PEP-confidential coordinator prefix (IA/PA denied), scope from
  the bound appointment only (BR-03).
- Appointment gates: project FINAL_SUBMITTED/UNDER_EXAMINATION,
  ACTIVE account + PROJECT_EXAMINER role, BR-16 current/former
  supervisor block (clean 409, trigger backstop translated),
  no duplicate ACTIVE appointment; bulk all-or-nothing.
- Effects: ACTIVE appointment + PENDING examiner assessment,
  project → UNDER_EXAMINATION, panel sets required panel size,
  audit IDs/status only, examiner notified summary + deep link.
- Removal: soft-remove with reason, discards PENDING/DRAFT
  assessment, blocked after submit and after result
  approval/publication; reappointment creates a fresh row.
- No schema changes.

## Impact

- New: examiner-appointment service/schemas/types/serializer,
  shared examination DTOs, tests.
- Modified: coordinator controller/routes/dependencies, error
  codes, audit actions, outbox events/templates, PEP test pins,
  AGENTS.md note.
