# Clario — Engineering Guide (AGENTS.md)

Clario is a multi-tenant SaaS for the final-year project lifecycle in Nigerian tertiary institutions. This file is the permanent engineering guide: read it before changing anything, and keep it current.

## 1. Tech stack

- **Backend**: Express 5 + TypeScript (ESM), `backend/src/server.ts` → `app.ts`; feature modules in `backend/src/modules/<name>/` (routes/controller/service/schemas/deps per module). Background work runs in a separate worker process, `backend/src/worker.ts` (today: the F-71 outbox relay + F-04 subscription expiry sweep).
- **Database**: PostgreSQL 16 with **Row-Level Security** as the tenant-isolation enforcement layer (`clario_app_role`, `tenant_isolation_policy`, forced RLS).
- **Cache/queue**: Redis 7 + **BullMQ** workers (idempotent, retry-safe jobs; external side effects go through the transactional outbox).
- **Validation/errors**: **Zod** at all boundaries; **RFC 9457 Problem Details** error envelopes (`shared/src/schemas/problem-details.ts`, `backend/src/errors/problem-details.ts`).
- **Client**: Next.js 16 App Router + Tailwind 4 in `/client` (currently create-next-app scaffold).
- **Contracts**: `@clario/shared-contracts` (`/shared`) — Zod schemas, domain enums, pagination scalars — consumed by both client and backend to keep validation/enum parity.

## 2. Monorepo structure

pnpm workspace (`pnpm@10.34.9`), run all pnpm commands **from the repo root**; root `pnpm-lock.yaml` is authoritative (`client/pnpm-lock.yaml` is a stale standalone leftover).

```text
/client          Next.js web application (own AGENTS.md — read it first)
/backend         Express API, Prisma schema/migrations, workers, tests
/shared          @clario/shared-contracts (Zod/domain contracts; built to gitignored dist/)
/infrastructure  docker-compose.yml (dev Postgres 16 + Redis 7)
/docs            All product specifications (index in §4)
```

## 3. Non-negotiable invariants

These are enforced in the database (`docs/clario_mvp_schema.sql` + migrations) and asserted by `backend/src/tests/infrastructure/database/tenant-isolation.test.ts`. Never bypass them in application code.

### 3.1 Institution tenant isolation via RLS
- Every tenant table carries `institution_id`; RLS is **forced** and the only policy is `tenant_isolation_policy` (`USING`/`WITH CHECK` = `current_app_institution_id()`), which reads the session GUC `app.current_institution_id`.
- Application queries must run through `withTenantTransaction()` in `backend/src/infrastructure/database/tenant-transaction.ts`: it binds the tenant GUCs with `set_config(..., true)` (**SET LOCAL** semantics — discarded at transaction end) and does `SET LOCAL ROLE clario_app_role`. Never touch tenant tables through a direct/superuser connection outside this helper.
- Platform-admin cross-tenant reads are explicit and opt-in via the GUC flags, never the default.
- `users` and `user_sessions` are **not** RLS-protected (they are addressed by an opaque session id / token digest, and `users.institution_id` is NULL for Platform Admins). The auth module therefore reads and writes them on the plain Prisma client; the tenant-scoped auth reads (`user_role_assignments`, `coordinator_appointments`) still go through `withInstitutionScopeTransaction()`.

### 3.2 Time: UTC persistence, Africa/Lagos evaluation (BR-NEW-01)
- All persisted timestamps are `TIMESTAMPTZ` (UTC). No local-time columns.
- Deadlines, reminders, overdue detection and defence schedules are **evaluated** in the institution's configured IANA timezone — default `Africa/Lagos` (WAT, UTC+1), exposed as `APP_TIMEZONE` in env config. Display formatting also uses that timezone; storage does not.

### 3.3 Currency: NGN in integer kobo only
- Money is stored and transmitted strictly as **integer kobo** (`*_kobo BIGINT` columns, e.g. `price_kobo`, `expected_amount_kobo`). No floats, no decimal-naira columns, no intermediate naira conversion — 1 NGN = 100 kobo.

### 3.4 Grading precision: NUMERIC(10,4)
- All intermediate grading/penalty calculations use PostgreSQL `NUMERIC(10,4)` and must not be rounded prematurely (late-penalty deduction happens before final rounding). Final results stored/displayed at 2 decimals, `ROUND_HALF_UP`; component scores and calculation version are retained for audit.

### 3.5 Append-only audit log (F-82)
- `audit_logs` is strictly immutable: a `BEFORE UPDATE OR DELETE` trigger raises `TAMPER_PROTECTION_VIOLATION`, plus `REVOKE UPDATE, DELETE ... FROM clario_app_role`. Rows form a per-institution hash chain (`previous_row_hash` → `row_integrity_hash`, sequence numbers). Never write UPDATE/DELETE paths for it.
- Write audit rows through `backend/src/infrastructure/audit/audit-writer.ts`: `appendAuditRecord(tx, …)` inside the caller's transaction (atomic with the mutation), or `AuditWriter.append(…)` standalone for security events. The chain itself is computed by the `compute_audit_hash_before_insert` trigger (per-institution advisory lock), so application code never supplies hashes. PEP denials already append `UNAUTHORIZED_ACCESS_ATTEMPT` records via `pep.audit-sink.ts`.

### 3.6 Transactional outbox (F-71–F-75)
- External side effects — notifications/emails (F-71 transactional email, F-72 in-app, F-73 dispatch, F-74 overdue, F-75 decision notifications) — are recorded as `transactional_outbox_events` **inside the business transaction** and dispatched after commit by the outbox relay in the worker process (`backend/src/worker.ts`, `infrastructure/outbox/`). A notification/email failure must never roll back the academic or administrative operation (BR-NEW-04c); jobs must be idempotent.
- The relay claims, dispatches and marks each event in one transaction (`FOR UPDATE SKIP LOCKED`), purges the payload on success (payloads can carry live credentials), and leaves failed events unprocessed with in-process exponential backoff. Event types are constants in `infrastructure/outbox/outbox-events.ts`; templates render in `email-templates.ts` (`AUTH_PASSWORD_RESET_REQUESTED`, `INSTITUTION_ONBOARDING_INVITATION`, `PLATFORM_ADMIN_INVITATION`, `SUBSCRIPTION_STATUS_CHANGED`). Email goes through the `EmailSender` port — only the log-only dev transport exists (`EMAIL_TRANSPORT=log`, rejected in production; `ses` fails worker startup until its adapter lands with F-73).

## 4. Specification index (`/docs`)

Requirements are referenced by ID in code comments and commits (`F-64`, `FR-227`, `BR-NEW-01`, `OD-…`, `SEC-…`). Where docs and code disagree, trust the code + tests; the files below are the source for *intent*.

**Discovery baseline (what to build)**
| File | Contents |
|---|---|
| `user-strories.md` | Original user stories v1.0; §10 lists open decisions |
| `features.md` | Feature catalogue `F-01`–`F-83` with user-story mapping |
| `actors.md` | Actor register (6 human actors, institution → programme hierarchy) |
| `mvp-p.md` | MVP scope and P0/P1/P2 prioritisation |
| `nfrs.md` | Discovery-baseline non-functional requirements |

**Normative MVP specification (how to build)**
| File | Contents |
|---|---|
| `clario_mvp_feature_specification1.md` … `5.md` | Detailed feature specs in 5 batches: (1) Modules A–B, (2) Modules A–E, (3) Modules F–H (groups, deadlines), (4) Modules I–J, (5) Modules K–P |
| `consolidated_functional_requirements.md` | Master register of all 290 requirements `FR-001`–`FR-290` |
| `consolidated_acceptance_criteria.md` | Master acceptance-criteria test specification |
| `clario_mvp_business_rules_and_end_to_end_workflows.md` | Business rules `BR-01`–`BR-30`, safeguards `BR-NEW-01`–`04`, full lifecycle workflows |
| `clario_mvp_rest_and_openapi_contract_specification.md` | REST/OpenAPI 3.1 contract; §1.2 = RFC 9457 error envelope |
| `clario_mvp_system_design_and_architecture.md` | Architecture blueprint: workers, outbox relay, PEP middleware, latency SLOs |
| `clario_mvp_implementation_defaults.md` | **Approved defaults** — stack, session timeouts, §8 grading precision, config boundaries; code defaults come from here |
| `clario_mvp_implementation_prompts.md` | Copy-paste per-feature implementation prompts (route → Zod → business → DB stages) |
| `clario_mvp_schema.sql` | **Authoritative physical schema** (44 tables, RLS, triggers) — must stay in sync with Prisma migrations |
| `clario_mvp_shared_contracts.ts` | Reference TypeScript contracts that `/shared` implements |
| `clario_mvp_traceability_matrix.md` | `F ↔ FR ↔ BR` bidirectional traceability and consistency audit |
| `clario_mvp_open_decisions_and_risk_register.md` | Unresolved decisions `OD-…` — bound them with config hooks, never invent answers |

**UI**
| File | Contents |
|---|---|
| `clario_ui_ux_screen_architecture_part_1_….md` | Global shell, WCAG 2.2 AA, Platform + Institutional Admin portals |
| `clario_ui_ux_screen_architecture_part_2_….md` | Project Coordinator portal (screen inventory, wireframes, flows) |
| `clario_ui_ux_screen_architecture_part_3_….md` | Supervisor, Student, Examiner portals |

### 4.1 OpenSpec change workflow and source-of-truth precedence

`openspec/` is the change ledger; it does **not** replace `/docs`. One source of truth per fact:

| Concern | Owner |
|---|---|
| Scope, features, FR/BR/AC, contracts, architecture, schema | `/docs` (authoritative; opsx commands never edit it) |
| Change plan (proposal, delta specs, tasks) | `openspec/changes/<name>/` — one folder per slice |
| Technical design | The `/docs` baseline first; `design.md` only for genuinely new decisions, citing the baseline it extends |
| Shipped-behavior index | `openspec/specs/<domain>/` — ID-anchored one-liners, grown bottom-up on archive |
| Verification gate, release prose, continuity | `/check verify` + `/test`, `/document`, `thoughts/ledgers/` (unchanged) |

**Precedence:** `/docs` > `openspec/` > chat history. If an artifact needs a decision the baseline does not contain, stop and propose the `/docs` update first — never invent requirement IDs or silently diverge.

**Change lifecycle:** `opsx-explore`/`opsx-propose` → `opsx-apply` → `/check verify` + `/test` → `opsx-sync` → archive. Archiving is forbidden until `/check verify` passes; the archive merges delta specs into `openspec/specs/`.

**ID rules:** every delta requirement heading carries an existing `[FR-xxx]` ID; new behavior is first minted in `docs/consolidated_functional_requirements.md` plus a traceability-matrix row. Keep `openspec/specs/` entries to a one-line SHALL + `_Source:_` pointer — never paste FR/BR/AC body text.

**Command map:** `opsx-explore`/`opsx-propose` supersede `/write-spec` + the `/slice` Phase-A loop; `opsx-apply` supersedes the `/slice` build phases; `opsx-sync`/`opsx-archive` supersede the spec-status part of `/sync`. `/check`, `/test`, `/document`, `/sync`, `/scope` remain as-is.

**Path note:** the stage-oriented workflow described by the global (`~/.config/opencode`) commands uses `docs/01-discovery`…`05-verification`, `docs/04-specs/`, and `.ai/memory/`; **none of those paths exist in this repo**. Canonical equivalents here: the flat `/docs` files in the tables above and `thoughts/ledgers/` for session continuity.

## 5. Commands (same order as CI, `.github/workflows/ci.yml`)

```bash
pnpm install --frozen-lockfile
pnpm --filter @clario/shared-contracts build   # mandatory first step
pnpm -r --if-present typecheck
pnpm --filter client lint
pnpm --filter backend build
pnpm --filter client build
cp .env.example .env                           # required before backend tests
pnpm --filter backend test
```

- Order matters: `shared` resolves via its **gitignored** `dist/`, so nothing typechecks until it is built. (Backend's `typecheck` script rebuilds it itself; plain `tsc` does not.)
- There are no root-level lint/typecheck/test scripts, and backend has no lint script — use `--filter`/`-r` as above.
- Single test file: `pnpm --filter backend exec vitest run src/tests/health.test.ts` (path is relative to `backend/`).

## 6. Env and dev services

- One **root** `.env` (gitignored) feeds everything; `backend/src/config/env.ts` loads it and Zod-validates eagerly — importing backend config without a valid `.env` throws at import time. Bootstrap with `cp .env.example .env`.
- `infrastructure/docker/docker-compose.yml` runs Postgres 16 on host port **5433** and Redis 7 on **6380** (non-default ports, to avoid clashes with other local containers). `.env.example` already points `DATABASE_URL`/`DIRECT_URL`/`REDIS_URL` at those ports — keep them aligned. Compose reads `POSTGRES_PASSWORD` from the environment.
- `OUTBOX_PAYLOAD_ENCRYPTION_KEY` (base64, 32 bytes) is **required**: it encrypts the live credentials carried by transactional-outbox payloads (F-71). `.env.example` ships a development placeholder that the config rejects when `NODE_ENV=production`.
- Backend dev: `pnpm --filter backend dev` (tsx watch, `PORT=3000`). `next dev` also defaults to port 3000 — pick another port when running both.
- Worker dev: `pnpm --filter backend worker` (outbox relay; built form `pnpm --filter backend start:worker`). It needs only PostgreSQL — no Redis until BullMQ jobs land. Relay poll/batch and email transport are env-configured (`OUTBOX_RELAY_*`, `EMAIL_TRANSPORT`, `APP_BASE_URL` for email deep links); in development the log transport prints email bodies so password-reset links are reachable.
- Subscriptions (F-03/F-04): platform surfaces under `/api/v1/platform/subscriptions`, `/platform/institutions/{id}/subscription`, `/platform/settings/grace-period`; institution billing under `/api/v1/institution/billing/*` (IA only, own tenant). `GRACE_PERIOD`/`EXPIRED` transitions are time-driven (FR-016, institution-timezone calendar days) and reconciled lazily on reads/login/session resolution plus a worker sweep; the PEP gate reads the real status from the session. Payments (F-67–F-69) are not built: plan selection parks in `PENDING_PAYMENT`, activation/renewal is a manual platform transition.
- Institution structure (F-09–F-12): IA-only (verified MFA, own tenant from session) routes under `/api/v1/institution` — `profile`, `timezone`, `faculties`, `departments`, `programmes`, `academic-sessions` (+ `/{id}/status`) — in `backend/src/modules/institution/` (billing stays separate). Programme `faculty_id` is derived from its Department (department reassignment cascades it); archive guards block active children/coordinator appointments/active-session projects and (Slice 4 Step 6) cohort registrations in ACTIVE sessions even when unallocated (UPCOMING-session registrations do not block); sessions transition UPCOMING → ACTIVE → CLOSED only (multiple ACTIVE/overlaps allowed, CLOSED terminal with `closed_at`/`closed_by`). Each prefix is explicitly classified non-confidential in the PEP.
- Institution users (F-13): IA-only routes under `/api/v1/institution/users` (directory search/filter + cursor pagination, create INVITED user + initial roles + `INSTITUTIONAL_USER_INVITATION` outbox event, PATCH profile/department/guardian-consent, deactivate with DB+Redis session revocation, recovery-assist reset/lockout-clear/resend) in `backend/src/modules/institution/` (`institution-user.service.ts`). Capacity counts ACTIVE+INVITED under a per-institution advisory lock against `contracted_max_users` (5,000 ceiling; no subscription row = ceiling only); email uniqueness is global, institutional ID per institution; self/last-active-IA deactivation blocked; guardian consent record-only (OD-22). Bulk CSV import (`POST /institution/users/bulk-import?dry_run=true|false`, multipart single `file` part, in-memory, 2 MiB / 1,000-row caps, atomic all-or-nothing with per-row error report, `department_code` only — a programme column is rejected) is built. Role replacement (F-14, `PUT /institution/users/{id}/roles`) is full replacement of a non-empty institutional role set (STUDENT exclusivity, never PLATFORM_ADMIN): revocation archives the assignment row, re-assignment reactivates it, IA/Coordinator grants set sticky `mfa_required`, self/last-active-IA demotion is blocked race-safely under the lifecycle lock, Coordinator removal is blocked by active appointments and Supervisor removal by a non-INACTIVE supervisor record, INVITED users may be re-roled but DEACTIVATED may not, and any removal or MFA-mandatory grant revokes DB+Redis sessions (FR-227). Coordinator appointments (F-15, `GET|POST /institution/coordinator-appointments` + `POST .../{id}/revoke`) bind one ACTIVE non-student user to exactly one ACTIVE Programme + UPCOMING/ACTIVE Session (multiple coordinators per pair allowed; duplicate ACTIVE user+pair rejected; replace = revoke + appoint): appointment auto-grants PROJECT_COORDINATOR + sticky `mfa_required` (new grant/flag revokes target sessions, FR-227) with a `COORDINATOR_APPOINTMENT_NOTIFICATION` outbox event; revoke archives the record, immediately revokes sessions bound to it (`SCOPE_REVOKED`, auth revalidation backstops), retains the Coordinator role until F-14 removal, and is idempotent when already revoked (no revocation email — FR-052 specifies none). Supervisor records (F-16, `GET|POST /institution/supervisors` + `PATCH .../{id}`) are one per ACTIVE non-student user (title, ACTIVE primary department, specialization tags, eligibility AVAILABLE/UNAVAILABLE_ON_LEAVE/INACTIVE, unrestricted transitions): create auto-grants PROJECT_SUPERVISOR (pure addition, no session revocation), INACTIVE does not auto-remove the role, and returning to non-INACTIVE re-grants it if F-14 removed it meanwhile. FR-053 permitted supervision programmes has no model column — deferred, strict schema rejects the field; workload limits (OD-04) and AC-F16-02 assignment blocking (F-24) are out of scope here. Both prefixes are classified non-confidential in the PEP; auto-grants serialize under the same lifecycle lock as F-13/F-14. Recorded pre-production follow-ups: recovery-assist dispatch rate limiting before real email transport, and a user reactivation endpoint before onboarding a real institution.
- Coordinator module (Slice 4, F-19–F-24 + F-27): Step 0 enabler in `backend/src/modules/coordinator/` — scope loader re-reading the appointment in-transaction (authoritative programme/session, revoked fails closed, BR-03; controller asserts PROJECT_COORDINATOR), shared write guard (UPCOMING+ACTIVE writable, CLOSED read-only `409 CLOSED_ACADEMIC_SESSION_READ_ONLY` AC-F12-03, archived programme `409 PROGRAMME_ARCHIVED`), per-project authorization by relationship (owner/group member/designated submitter/assigned supervisor via ACTIVE supervision history/coordinator-of-scope, SEC-11/SEC-12, BR-08 assertion), module audit helper (project/programme/session scope + confidential flag, IDs/status only), Slice 4 audit codes + outbox events/templates registered ahead of producers (summary + deep link only, FR-248), shared DTO/enum Zod schemas. `/api/v1/coordinator`, `/supervisor`, `/student`, `/examiner` prefixes, `/projects/{id}/topic-proposals`, and `/projects/{id}/group` (FR-076 roster PII) are PEP-confidential (IA/PA denied, F-18); the non-confidential `/projects` metadata rule is depth-capped to `/projects` + `/projects/{id}` (Step 6 sweep: deeper unknown record routes fall through to unclassified and deny IA/PA; a deep `platform` segment likewise no longer reclassifies academic routes) and must never serialize academic content — no metadata handler is mounted (F-17 deferred, decision 14). Capacity gate + lifecycle lock extracted to `modules/institution/institution-capacity.ts` (shared by F-13/F-15 and F-19 cohort creation). Approved Slice 4 defaults: allocate-first (project shell → topic → supervisor), exactly one designated submitter, one active topic proposal, email-only notifications, F-17/F-26/FR-053 deferred, zero schema changes. Step 1 cohort registration (F-19, `GET|POST /coordinator/students`, `PATCH /coordinator/students/{id}`, `POST /coordinator/students/{id}/remove` — PATCH/remove are documented REST deviations): register an existing STUDENT user (INVITED ok, DEACTIVATED rejected, no capacity consumed, matriculation = institutional ID) or create a new INVITED student in-transaction (STUDENT role only, programme's department, capacity gate, global email uniqueness, invitation + cohort-notification outbox events); duplicate student/matriculation per (Programme, Session) rejected (FR-060), same student in another programme/session allowed; roster search + participation/allocation/topic-status filters, matriculation-ordered cursor pagination; PATCH corrects matriculation number keeping the user's institutional ID in sync; removal hard-deletes only an unallocated, never-submitted registration (user untouched). Step 2 bulk cohort CSV (`POST /coordinator/students/bulk-import?dry_run=`, documented REST deviation, mirroring F-13: atomic whole-file validation, dry-run/rejected write nothing, per-row report never echoes cells, 2 MiB/1,000-row caps; row matching an existing STUDENT by email+matriculation registers them with no capacity consumed and file identity fields not applied, identity mismatches are per-row errors, new rows create INVITED students under capacity for new users only, one batch audit counts/IDs only; shared CSV decode/upload boundary in `infrastructure/csv-import/`). Step 3 allocation/groups/submitter (F-21–F-23): allocate-first project shells — `POST /coordinator/allocations/individual` (audit only, no spec'd notification event) and `GET|POST /coordinator/groups` + `GET /coordinator/groups/{id}` (unique group code per scope, checked case-insensitively; ≥2 unallocated members, no maximum, exactly one designated submitter who must be a member; wire follows the shared DTO `member_student_registration_ids` + `designated_submitter_registration_ids`, a documented deviation from the REST example's `members[]` shape; assignment notifications to all members); `PUT /coordinator/groups/{id}/submitter` full replacement (empty set rejected AC-F23-03, same submitter is an audited-nothing no-op, notifications to previous + new submitter only); membership adjustment (documented REST deviations `POST /coordinator/groups/{id}/members`, `.../members/{registration_id}/remove|transfer`) only before topic approval (OD-01: APPROVED proposal or approved topic title blocks), mandatory 10–500-char justification in audit, group retains ≥2, removing/transferring the submitter requires a replacement from remaining members, removed students return to UNASSIGNED/REGISTERED_AWAITING_TOPIC and their archived member row reactivates on re-add (unique registration row), transfer writes source+target audits and returns the source group; one active allocation per registration (FR-071) enforced under the lifecycle lock, already-allocated is a validation field error; roster `GET /projects/{id}/group` by relationship (member/assigned supervisor/coordinator-of-scope, IA/PA denied). Step 4 topic proposals/review (F-20): `POST|GET /projects/{id}/topic-proposals` + `POST .../{proposal_id}/decision|alternative-response` and `GET /coordinator/topic-proposals` monitoring — owner/designated-submitter-only formal submission (BR-08, non-designated member `409 BR_08_DESIGNATED_SUBMITTER_ONLY`), one active proposal per project under the lifecycle lock (decision 9), status `SUBMITTED_AWAITING_SUPERVISOR`/`UNDER_SUPERVISOR_REVIEW` by ACTIVE supervision history, revision parent linkage (auto-linked when omitted after rejection), exact normalized-title duplicate warning (decision 10, non-blocking); decisions assigned-supervisor-only (BR-26, coordinator read-only monitoring with FR-069 vocabulary incl. `NO_TOPIC_PROPOSED`, no topic content), APPROVE locks `approved_topic_title` + supersedes pending + `ACTIVE_SUPERVISION`, REJECT/SUGGEST_ALTERNATIVE require feedback 20–2,000 (declined alternative becomes REJECTED); alternative ACCEPT carries full revised fields and creates a new iteration for final sign-off (OD-02, never auto-approval), DECLINE rejects awaiting revision; audit/outbox carry IDs/status/decision only, never topic/feedback content. Step 5 supervisor assignment (F-24 + F-25-lite): `GET /coordinator/supervisors` selector lists only assignable supervisors (AVAILABLE eligibility AC-F16-02, ACTIVE account, active PROJECT_SUPERVISOR role; institution-wide — FR-053 permitted programmes deferred, no department gate) with derived institution-wide `active_assigned_projects_count` (read-only, no F-26 limit OD-04), search/department filter, no email/institutional ID serialised; `POST /coordinator/projects/assign-supervisor` single + bulk (≤1,000 project IDs, duplicates rejected) all-or-nothing under the lifecycle lock (decision 11) — every project in appointment scope, lifecycle TOPIC_PROPOSAL, no existing ACTIVE assignment (assigning over a supervisor is rejected; change goes through F-27 Step 6), current proposal `SUBMITTED_AWAITING_SUPERVISOR` only (BR-05, `409 BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR`; rejected/superseded/alternative-suggested do not satisfy), supervisor AVAILABLE + ACTIVE + role-holding; effects per project: ACTIVE supervision-history row, `current_supervisor_user_id` sync, proposal → `UNDER_SUPERVISOR_REVIEW`, `SUPERVISOR_ASSIGNED` audit (IDs/status only), outbox notifications to supervisor + all project students. Roster/group/monitoring carry `assigned_supervisor_eligibility_status` (FR-055 flag so coordinators spot UNAVAILABLE_ON_LEAVE/INACTIVE assignments for F-27). Step 6 reassignment + confidentiality hardening (F-27/F-18, final Slice 4 step): `POST /coordinator/projects/{project_id}/reassign-supervisor` (`supervisor_record_id` + mandatory `reason` 10–500, decision 12) under the lifecycle lock — cross-scope project 404, no ACTIVE supervisor is a validation error (use F-24), new supervisor passes the F-24 gates and must differ from current, sitting ACTIVE examiner blocked `409 BR_16_EXAMINER_SUPERVISOR_CONFLICT` (FR-162), results-published blocked (lifecycle RESULTS_PUBLISHED/COMPLETED, result-approval PUBLISHED, `published_at`, or any published consolidated result); atomic handover flips the former history row to `REASSIGNED_HISTORICAL` with ended_at/by/reason, creates the new ACTIVE row, syncs `current_supervisor_user_id`, preserves topic status/approvals (BR-10), A→B→A allowed, both supervisors retained in history (BR-16/AC-F27-02, DB trigger backstops examiner appointment), former access revoked immediately via ACTIVE-history relationship (SEC-12), `SUPERVISOR_REASSIGNED` audit with reason as justification (IDs/status snapshots only), outbox notifications to new + former + every student (summary + deep link, no topic content/reason). F-18 sweep pins every mounted route's PEP classification in tests (IA/PA and dual IA+Supervisor denied `403 CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED` on confidential surfaces incl. reassignment, BR-25).
- Document storage (Slice 5 Step 0, F-76–F-78): storage adapter in `backend/src/infrastructure/storage/` (local-filesystem dev/test driver, S3-compatible SigV4 production driver, no DB blobs, no presigned URLs — single-shot streamed upload through the API, API-streamed downloads, decisions 3–5); upload pipeline = 50 MB streamed-to-temp cap, extension allow-list (`pdf/doc/docx/ppt/pptx`, per-milestone narrowing later), magic-byte inspection incl. ZIP central-directory parts for docx/pptx, SHA-256, filename sanitisation, malware scan via adapter (ClamAV `clamd` INSTREAM in production, fail closed; explicit dev-only `MALWARE_SCAN_MODE=bypass` rejected in production, as is `STORAGE_DRIVER=local`). `storage_objects` rows are written `PENDING_SCAN` explicitly and promoted to `CLEAN` only on a scan verdict (the column default is `CLEAN`; migration `20270101160000` relaxed the init CHECK that forced `CLEAN`-only so the lifecycle can exist); infected/unscannable uploads store no row. Idempotency-token retries return the original object (DAT-05). Download `GET /api/v1/documents/{id}/download` is PEP-confidential (IA/PA denied), relationship-authorized per project on every request, coordinator metadata-only except extension evidence (decision 6), former supervisor revoked via ACTIVE history, non-CLEAN never downloadable, denied attempts audited `DOCUMENT_DOWNLOAD_DENIED`/`DENIED` (FR-268). All Slice 5 prefixes are PEP-classified confidential in Step 0; Slice 5 audit codes + outbox events/templates registered ahead of producers (summary + deep link only). Production still needs the user's storage provider/bucket/credentials decision (OD-15) and a reachable ClamAV daemon.
- Milestones/deadlines (Slice 5 Step 1, F-29/F-30): coordinator routes `GET|POST /coordinator/milestones`, `PATCH|DELETE /coordinator/milestones/{id}`, `PUT /coordinator/milestones/order`, `PUT /coordinator/programme-guidelines` in `backend/src/modules/coordinator/milestone.service.ts` (scope from appointment, PEP-confidential, IA/PA denied). Ordered 1..N append-only sequence, at most one FINAL_SUBMISSION and it must be last, case-insensitive title uniqueness, permitted extensions subset of platform allow-list; deadlines offset-bearing instants stored UTC, displayed with institution timezone label (FR-094), chronologically non-decreasing and inside session dates (FR-095); configuration writable UPCOMING+ACTIVE, CLOSED read-only (decision 20). `project_milestone_states` materialised at milestone configuration (existing projects), at allocation, and as topic-approval backstop which unlocks Milestone 1 (FR-090 gating in `milestone-state.ts`); deadline changes propagate to states with no approved extension + overdue re-evaluation (FR-096/FR-097), notify project students/supervisors via outbox, audited with previous/resulting values. Delete only when unreferenced by submissions/states/extensions (decision 7, sequence renumbered); reorder blocked after submissions or any unlocked state; type change blocked after submissions; no-op patch/guidelines/reorder writes nothing. Guidelines are programme-level (decision 8), audit presence/length only. Zero schema changes.
- First Platform Admin (F-05): set `BOOTSTRAP_PLATFORM_ADMIN_NAME`/`_EMAIL` (both or neither) and run `pnpm --filter backend bootstrap:platform-admin` (built form `start:bootstrap:platform-admin`). It creates an `INVITED` admin and queues the activation email on the outbox; it no-ops once an `ACTIVE`/`INVITED` platform admin exists, so it is safe to leave configured.

## 7. Prisma and schema (easy to get wrong)

- Always use the `prisma7` scripts — run each one on its own, with its own `pnpm --filter backend` prefix (a `|` chain is read by the shell as a pipeline, not as a list of scripts). They pass `--config prisma7.config.ts`, which loads the root `.env`:
  - `pnpm --filter backend db:generate` — regenerate the committed client
  - `pnpm --filter backend db:migrate:dev` — create/apply a dev migration
  - `pnpm --filter backend db:validate` — validate the schema
  - `pnpm --filter backend db:studio` — open Prisma Studio

  The plain `prisma` binary is v8 RC and only used by `postinstall: prisma skills sync` (non-fatal, `|| exit 0`) — don't mix the two.
- The generated client is **committed** at `backend/src/generated/prisma` (unlike `dist/`, which is gitignored). Run `db:generate` after every schema change and commit the regenerated files.
- `docs/clario_mvp_schema.sql` is the authoritative physical schema. `tenant-isolation.test.ts` enforces that Prisma migrations match it: exactly **44 tables, 90 indexes, 7 triggers**, RLS `tenant_isolation_policy` forced on every tenant table, and `prisma7 migrate diff` reporting `No difference detected`. Any schema change therefore needs all of: `prisma/schema.prisma` edit, new migration, `docs/clario_mvp_schema.sql` kept in sync, `db:generate`, and the counts above updated if tables/indexes/triggers change.

## 8. Tests

- Vitest; suite lives in `backend/src/tests/**/*.test.ts` (preferences in `test-preferences.json`).
- Full `pnpm --filter backend test` **requires a Docker daemon**: `modules/auth/auth.integration.test.ts` and `infrastructure/database/tenant-isolation.test.ts` start testcontainers (postgres:16, redis:7-alpine) with a 300s setup timeout. Everything else mocks prisma/redis and needs no services.
- The quick no-Docker checks are `src/tests/app.test.ts`, `src/tests/health.test.ts`, and `src/tests/middleware/*.test.ts` (CI re-runs exactly these as its "integration" step).

## 9. Client / Next.js

- Read `client/AGENTS.md` before touching `client/`: Next 16 differs from what you know; guides are in `client/node_modules/next/dist/docs/` (resolve from `client/`, not the repo root).
- The `<!-- BEGIN:nextjs-agent-rules -->` block in `client/AGENTS.md` is re-added by `next dev` — commit it with your work rather than stripping it from the diff.
- Lint with `pnpm --filter client lint` (flat `eslint.config.mjs`, ignores `.next/`).
