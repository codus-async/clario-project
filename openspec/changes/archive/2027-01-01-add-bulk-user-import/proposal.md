## Why

Slice 3 Step 2 shipped the single-user lifecycle (F-13), but institutions
onboard hundreds of students and staff at once: FR-038 requires validated
bulk CSV upload with a row-by-row validation preview (UI §5.2.2 wizard),
capacity enforcement for the whole batch (FR-039), and activation emails
per imported user (FR-040). This is Slice 3 Step 3; role assign/revoke and
coordinator/supervisor records are the following steps.

## What Changes

- `POST /institution/users/bulk-import` (Module B, IA + verified MFA, own
  tenant from session only): multipart upload with exactly one `file` part,
  held in memory only, capped at 2 MiB and 1,000 data rows. No document
  storage (that is F-76).
- Dry-run preview via `?dry_run=true` (the wizard's Step 2): full
  whole-file validation returning a per-row error report (physical line
  number, field, code, message) plus capacity state; writes nothing — no
  users, no outbox events, no audit record. The confirm step re-uploads
  without the flag; no uploaded personal data is staged server-side.
- CSV contract: UTF-8, header row required, columns in any order. Required:
  `full_name`, `email`, `institutional_id`, `department_code`,
  `initial_roles`, `is_under_18`. Optional: `guardian_name`,
  `guardian_email`, `guardian_consent_status`. `initial_roles` is a
  pipe-separated role-code list; `is_under_18` accepts
  true/false/yes/no/1/0. Unknown, missing or duplicate headers are rejected;
  a `programme_code` column is rejected explicitly.
- Atomic all-or-nothing import: row shape (identical rules to
  single-create), in-file duplicate emails/IDs (case-insensitive), existing
  global emails, existing institutional IDs in tenant, unknown/archived
  department codes, role compatibility (FR-046), guardian consistency
  (FR-041), and capacity for the entire batch are all validated before any
  creation; any error rejects everything with the per-row report (RFC 9457
  envelope, report as the `import_report` extension member).
- Success is one transaction: all `INVITED` users + role assignments + one
  `INSTITUTIONAL_USER_INVITATION` outbox event per user + one batch audit
  record (`INSTITUTIONAL_USERS_BULK_IMPORTED`, created user IDs and counts
  only — never CSV content). IA/Coordinator rows set `mfa_required`
  immediately, as in single-create.
- New dependencies: `multer` (multipart, memory storage) and `csv-parse`
  (strict CSV decoding with BOM/CRLF/quoted-field handling) — the first
  file-upload surface. Extension/content-type allowlist, strict UTF-8
  decoding, NUL rejection; error reports never echo cell values
  (formula-injection safe); no CSV content in logs/audit beyond counts.
- Shared DTOs in `@clario/shared-contracts`; the route sits under the
  already-classified `/api/v1/institution/users` PEP prefix (pinned by test).

## Capabilities

### Modified Capabilities

- `institution-users`: FR-038 bulk import, FR-039 batch capacity, FR-041
  guardian fields per row.
- `audit`: new `INSTITUTIONAL_USERS_BULK_IMPORTED` batch action code.

## Non-goals

- Role assign/revoke endpoint (Step 4), coordinator appointments /
  supervisor records (Step 5), client UI (the wizard is a later client
  slice), document storage (F-76). Database schema/migration changes — none
  needed.
- Recorded pre-production follow-ups, explicitly out of scope here:
  recovery-assist dispatch rate limiting before real email transport, and a
  user reactivation endpoint before onboarding a real institution.

## Decisions where the baseline is silent

- User-approved defaults (Slice 3 plan + Step 2 review): atomic import with
  dry-run preview, 1,000-row cap; capacity counts ACTIVE + INVITED and binds
  regardless of subscription status; duplicate emails rejected globally;
  guardian consent record-only (OD-22); `initial_roles` is a list with
  STUDENT exclusivity; affiliation is department-only — the CSV uses
  `department_code`, no programme column and no schema change (programme
  membership arrives with Slice 4 cohort registration).
- Dry-run is a query flag, not a form field, so the multipart body carries
  exactly one part; dry-run and rejected imports write no audit record
  (nothing mutated; the report is the record of the attempt).
- One batch audit record rather than per-user records; it carries the
  created user IDs for traceability.
- Transport/file-level failures (oversized file, malformed CSV, bad
  headers, >1,000 rows) are RFC 9457 errors (413/400); row-level validation
  failures return the structured per-row report (200 preview, 400 with
  `import_report` extension on confirm).
- Empty `department_code` cell means no primary department (mirrors
  single-create's optional affiliation); empty `is_under_18` is an error,
  never a silent default.
