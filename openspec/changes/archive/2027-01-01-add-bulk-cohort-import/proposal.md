## Why

Slice 4 Step 1 shipped single cohort registration (F-19), but coordinators
register whole cohorts at once. This is Slice 4 Step 2: bulk cohort CSV
import mirroring the settled F-13 bulk contract (Slice 3 Step 3), so the
preview/atomic/report behaviour coordinators and IAs see is identical.
Allocation/groups/topics/supervisor assignment are Steps 3–6.

## What Changes

- `POST /coordinator/students/bulk-import?dry_run=true|false` (Module C,
  coordinator appointment scope, PEP-confidential prefix): multipart upload
  with exactly one `file` part, in memory only, capped at 2 MiB and 1,000
  data rows — identical caps to F-13. REST folds bulk into
  `POST /coordinator/students`; the sub-route is the documented deviation
  (Slice 4 plan decision 4).
- CSV contract: UTF-8, header row required, columns in any order. Required:
  `full_name`, `email`, `matriculation_number`, `is_under_18`. Optional:
  `guardian_name`, `guardian_email`, `guardian_consent_status`.
  `is_under_18` accepts true/false/yes/no/1/0. Unknown/missing/duplicate
  headers rejected; programme/session/institution/department/roles columns
  rejected explicitly — scope comes from the appointment (BR-03).
- Row identity matching: email + matriculation number matching the same
  existing tenant STUDENT user registers that user (INVITED allowed,
  DEACTIVATED rejected, no capacity consumed, file identity fields not
  applied). Email/matriculation pointing at different users, or one
  matching while the other disagrees, is a per-row identity-mismatch error.
  A row matching nobody creates the INVITED student exactly as single
  registration (STUDENT role, programme's department, capacity gate,
  global email uniqueness, invitation outbox).
- Atomic whole-file validation: row shape, guardian consistency (FR-041),
  in-file duplicates, in-cohort duplicates (FR-060), identity matching and
  capacity for the batch's new users (FR-039) are all checked before any
  creation; any error rejects everything. Dry-run preview and rejected
  imports write nothing — no users, registrations, outbox events or audit
  record. Per-row report never echoes cell values; confirm rejection rides
  as the RFC 9457 `import_report` extension member, as in F-13.
- Success is one transaction: new INVITED users + STUDENT role assignments
  + all registrations + invitation events (new users) + cohort
  notifications (every registered student, FR-061) + one batch audit record
  (`COHORT_REGISTRATIONS_BULK_IMPORTED`, counts/IDs only, never CSV
  content).
- Shared CSV decode/header helpers and the generic upload boundary are
  extracted to `backend/src/infrastructure/csv-import/`; F-13 keeps its
  column contract and behaviour on top of them.
- Write guard applies to dry-run too (CLOSED session / archived programme
  → 409): the preview previews a write that cannot currently be performed.

## Capabilities

### Modified Capabilities

- `cohort-registration`: FR-059 bulk registration, FR-060 in-cohort
  duplicates, FR-061 notification per registered student, FR-039 batch
  capacity for new users.

## Non-goals

- Allocation/groups (Step 3), topic proposals (Step 4), supervisor
  assignment (Step 5), reassignment (Step 6), client UI, document storage
  (F-76). Database schema/migration changes — none needed.

## Decisions where the baseline is silent

- All 15 Slice 4 defaults user-approved 2027-01-01; bulk import mirrors
  F-13 (plan decision 4): atomic, dry-run query flag, 2 MiB / 1,000-row
  caps, no server-side staging of uploaded personal data.
- Identity matching is exact on both email and matriculation number; the
  import never guesses which copy of a mismatched identity is right, and
  never updates an existing user's identity fields from the file (that is
  the IA's F-13 surface).
- Capacity `requested_users` counts only new users; duplicate-in-file
  second occurrences are the same identity and are not double-counted.
- One batch audit record rather than per-student records (unlike single
  new-student registration's dual audit); it carries created registration
  and user IDs for traceability.
