import {
  CLARIO_HTTP_HEADERS,
  CONFIDENTIALITY_BLOCKED_ADMIN_ROLES,
  MANDATORY_MFA_ROLES,
  RoleCode,
  SubscriptionStatus,
} from "@clario/shared-contracts";
import { z } from "zod";

import { AppError, type FieldError } from "../../errors/app-error.js";
import { ERROR_CODES, type DocumentedErrorCode } from "../../errors/error-codes.js";
import {
  TenantContextSchema,
  type TenantContext,
} from "../../infrastructure/database/tenant-transaction.js";
import {
  inactivityTimeoutMinutesFor,
  type AuthConfig,
} from "../auth/auth.config.js";
import type { AuthSessionContext } from "../auth/auth.types.js";
import type { PepGate, PepOptions } from "./pep.types.js";

/**
 * A denial raised by one of the five gates. Carries the gate tag so the
 * middleware's security-event sink (FR-231) can report *which* gate fired
 * without re-deriving it from the error code. Still an `AppError`, so the
 * RFC 9457 error handler renders it unchanged.
 */
export class PepDenialError extends AppError {
  public readonly gate: PepGate;

  constructor(
    code: DocumentedErrorCode,
    gate: PepGate,
    detail: string,
    fieldErrors?: FieldError[],
  ) {
    super(code, detail, fieldErrors);
    this.gate = gate;
  }
}

// ---------------------------------------------------------------------------
// Defaults (overridable through PepOptions)
// ---------------------------------------------------------------------------

export const DEFAULT_PEP_OPTIONS: PepOptions = {
  enforcePathPrefix: "/api/v1",
  exemptPathPrefixes: ["/api/v1/auth"],
  coordinatorPathPrefix: "/api/v1/coordinator",
  /**
   * Gate-4b route classification (BR-25, SEC-14/SEC-15, audit M-9).
   *
   * Ordered, first-match-wins path prefixes; `{id}` matches one arbitrary
   * segment. Everything not matched is **unclassified** and denies
   * Institutional/Platform Admin contexts — the gate never defaults an
   * unknown route to non-confidential. Platform surfaces are handled
   * separately via `platformPathSegment`.
   *
   * The `/api/v1/projects` metadata entry MUST stay after every
   * `/api/v1/projects/{id}/…` record entry: it is a prefix match and would
   * otherwise swallow the confidential record routes.
   */
  routeClassificationRules: [
    // Administrative / infrastructure surfaces admins must reach.
    {
      prefix: "/api/v1/auth",
      classification: "non_confidential",
      basis: "F-64/F-65 flows; exempt from the PEP anyway",
    },
    {
      prefix: "/api/v1/institutions",
      classification: "non_confidential",
      basis: "institution administration (FR-230 metadata)",
    },
    {
      prefix: "/api/v1/users",
      classification: "non_confidential",
      basis: "user administration (FR-230 metadata)",
    },
    {
      prefix: "/api/v1/institution/billing",
      classification: "non_confidential",
      basis: "IA subscription/billing routes stay reachable (FR-011, FR-244)",
    },
    // F-09–F-12 institutional structure (Module B): administrative metadata
    // an IA must reach; explicitly classified so the gate never has to guess.
    {
      prefix: "/api/v1/institution/profile",
      classification: "non_confidential",
      basis: "institution profile (FR-036)",
    },
    {
      prefix: "/api/v1/institution/timezone",
      classification: "non_confidential",
      basis: "institution timezone setting (FR-036)",
    },
    {
      prefix: "/api/v1/institution/faculties",
      classification: "non_confidential",
      basis: "faculty administration (F-09, FR-025–FR-027)",
    },
    {
      prefix: "/api/v1/institution/departments",
      classification: "non_confidential",
      basis: "department administration (F-10, FR-028–FR-030)",
    },
    {
      prefix: "/api/v1/institution/programmes",
      classification: "non_confidential",
      basis: "programme administration (F-11, FR-031–FR-033)",
    },
    {
      prefix: "/api/v1/institution/academic-sessions",
      classification: "non_confidential",
      basis: "academic session administration (F-12, FR-034–FR-037)",
    },
    {
      prefix: "/api/v1/institution/users",
      classification: "non_confidential",
      basis: "institutional user and role administration (F-13/F-14, FR-038–FR-048)",
    },
    {
      prefix: "/api/v1/institution/coordinator-appointments",
      classification: "non_confidential",
      basis: "coordinator appointment administration (F-15, FR-049–FR-052)",
    },
    {
      prefix: "/api/v1/institution/supervisors",
      classification: "non_confidential",
      basis: "supervisor record administration (F-16, FR-053–FR-055)",
    },
    {
      prefix: "/api/v1/billing",
      classification: "non_confidential",
      basis: "IA billing/export routes stay reachable (FR-244)",
    },
    {
      prefix: "/api/v1/subscriptions",
      classification: "non_confidential",
      basis: "subscription administration (FR-244)",
    },

    // Slice 4 role surfaces (Modules C/D): confidential as a whole. The
    // coordinator prefix carries cohort rosters (student PII) and topic
    // monitoring; supervisor/student/examiner prefixes carry academic
    // records. FR-057 limits IA visibility to F-09–F-16 metadata, and
    // Slice 4 gives IA no project/cohort endpoint (approved decision 14),
    // so no per-route non-confidential exception exists here.
    {
      prefix: "/api/v1/coordinator",
      classification: "confidential",
      basis: "coordinator cohort/allocation/topic surfaces (F-18, FR-056)",
    },
    {
      prefix: "/api/v1/supervisor",
      classification: "confidential",
      basis: "supervisor academic surfaces (F-18, SEC-12)",
    },
    {
      prefix: "/api/v1/student",
      classification: "confidential",
      basis: "student academic surfaces (F-18, SEC-11)",
    },
    {
      prefix: "/api/v1/examiner",
      classification: "confidential",
      basis: "examiner academic surfaces (F-18, SEC-13)",
    },

    // Confidential academic records inside the project tree (BR-25).
    {
      prefix: "/api/v1/projects/{id}/group",
      classification: "confidential",
      basis: "group roster incl. member identity (F-22, FR-076, SEC-11)",
    },
    {
      prefix: "/api/v1/projects/{id}/topic-proposals",
      classification: "confidential",
      basis: "topic proposals incl. decision/alternative-response (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/submissions",
      classification: "confidential",
      basis: "submissions (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/documents",
      classification: "confidential",
      basis: "project documents (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/discussions",
      classification: "confidential",
      basis: "discussions (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/assessments",
      classification: "confidential",
      basis: "assessments (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/grades",
      classification: "confidential",
      basis: "grades (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/marks",
      classification: "confidential",
      basis: "marks/scores — the audit's unclassified-grade example (M-9)",
    },
    {
      prefix: "/api/v1/projects/{id}/scores",
      classification: "confidential",
      basis: "scores (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/results",
      classification: "confidential",
      basis: "results (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/feedback",
      classification: "confidential",
      basis: "feedback (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/rationale",
      classification: "confidential",
      basis: "assessment rationale (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/milestones",
      classification: "confidential",
      basis: "milestones (SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/versions",
      classification: "confidential",
      basis: "document versions (SEC-14)",
    },
    // Slice 5 workspace surfaces (F-28–F-44, F-76–F-78; Step 0 pins
    // every prefix ahead of its endpoints). Workspace, uploads and
    // extensions carry academic content/metadata; the coordinator
    // milestone/progress/extension/penalty surfaces are academic-record
    // adjacent (decision 6: coordinator metadata-only, IA/PA denied
    // throughout). The coordinator prefix rule above already covers
    // `/coordinator/*`; the explicit entries pin intent per surface.
    {
      prefix: "/api/v1/projects/{id}/workspace",
      classification: "confidential",
      basis: "project workspace incl. approved topic (F-28, SEC-11)",
    },
    {
      prefix: "/api/v1/projects/{id}/uploads",
      classification: "confidential",
      basis: "document uploads (F-76, SEC-14)",
    },
    {
      prefix: "/api/v1/projects/{id}/extensions",
      classification: "confidential",
      basis: "deadline extensions + evidence (F-42, SEC-14)",
    },
    {
      prefix: "/api/v1/groups/{id}/shared-documents",
      classification: "confidential",
      basis: "shared group documents (F-37, SEC-11)",
    },
    {
      prefix: "/api/v1/documents/{id}/download",
      classification: "confidential",
      basis: "authorised document download (F-77, FR-022/FR-056)",
    },
    {
      prefix: "/api/v1/supervisor/dashboard",
      classification: "confidential",
      basis: "supervisor dashboard (F-28, SEC-12)",
    },
    {
      prefix: "/api/v1/coordinator/milestones",
      classification: "confidential",
      basis: "milestone configuration (F-29, decision 6)",
    },
    {
      prefix: "/api/v1/coordinator/progress-monitoring",
      classification: "confidential",
      basis: "coordinator progress monitoring metadata (F-31, BR-26)",
    },
    {
      prefix: "/api/v1/coordinator/extensions",
      classification: "confidential",
      basis: "coordinator extension decisions (F-42, decision 6)",
    },
    {
      prefix: "/api/v1/coordinator/late-penalty-policy",
      classification: "confidential",
      basis: "late-penalty policy (F-44, decision 6)",
    },
    {
      prefix: "/api/v1/coordinator/assessment-structure",
      classification: "confidential",
      basis: "assessment structure (F-51, FR-172)",
    },
    {
      prefix: "/api/v1/coordinator/late-penalties",
      classification: "confidential",
      basis: "late-penalty overrides (F-44, decision 6)",
    },

    // Confidential academic records outside the project tree.
    {
      prefix: "/api/v1/results",
      classification: "confidential",
      basis: "results (SEC-14)",
    },
    {
      prefix: "/api/v1/grades",
      classification: "confidential",
      basis: "grades (SEC-14)",
    },
    {
      prefix: "/api/v1/marks",
      classification: "confidential",
      basis: "marks (SEC-14)",
    },
    {
      prefix: "/api/v1/scores",
      classification: "confidential",
      basis: "scores (SEC-14)",
    },

    // Project list + single-project metadata (FR-230 "metadata only").
    // LAST: this prefix would otherwise swallow every record route above.
    // Serializer constraint (Slice 4 Step 0): nothing academic may ever be
    // exposed through this rule — no approved_topic_title, topic status,
    // feedback or grades. Per-project authorization additionally denies
    // IA/PA roles on project routes (no IA project endpoint in Slice 4).
    {
      prefix: "/api/v1/projects",
      classification: "non_confidential",
      basis: "project list and metadata only (FR-230)",
      // Depth-capped (Step 6 sweep): only `/projects` and
      // `/projects/{id}` are metadata; any deeper segment is a record
      // route and must match a confidential rule above or fall through
      // to unclassified (admin contexts denied). No metadata handler
      // is mounted in Slice 4 (decision 14) — when one lands, its
      // serializer must carry no academic content.
      maxSegments: 4,
    },
  ],
  billingPathSegments: [
    "billing",
    "subscription",
    "renew",
    "payment",
    "invoice",
    "export",
  ],
  platformPathSegment: "platform",
};

export function resolvePepOptions(overrides?: Partial<PepOptions>): PepOptions {
  return { ...DEFAULT_PEP_OPTIONS, ...overrides };
}

// ---------------------------------------------------------------------------
// Error helpers
// ---------------------------------------------------------------------------

function denial(
  code: DocumentedErrorCode,
  gate: PepGate,
  detail: string,
  fieldErrors?: FieldError[],
): PepDenialError {
  return new PepDenialError(code, gate, detail, fieldErrors);
}

// ---------------------------------------------------------------------------
// Path classifiers (gates 4 and 5)
// ---------------------------------------------------------------------------

function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function matchesSegmentSubstrings(
  path: string,
  needles: readonly string[],
): boolean {
  const lowered = path.toLowerCase();
  return needles.some((needle) => lowered.includes(needle));
}

export function isExemptPath(path: string, options: PepOptions): boolean {
  return options.exemptPathPrefixes.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

export function isEnforcedPath(path: string, options: PepOptions): boolean {
  const prefix = options.enforcePathPrefix;
  return path === prefix || path.startsWith(`${prefix}/`);
}

export function isCoordinatorPath(path: string, options: PepOptions): boolean {
  const prefix = options.coordinatorPathPrefix;
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * Platform Admin surfaces (`/api/v1/platform/...`) are never academic
 * records. Only the segment immediately after `/api/v1` counts
 * (Slice 4 Step 6 F-18 sweep): a `platform` segment deeper in the
 * path — e.g. `/api/v1/coordinator/platform/...` or
 * `/api/v1/projects/{id}/platform` — must not reclassify a
 * confidential academic route as a platform surface.
 */
export function isPlatformAdminPath(path: string, options: PepOptions): boolean {
  const segments = segmentsOf(path);
  const platformSegmentIndex = segmentsOf(options.enforcePathPrefix).length;
  return (
    (segments[platformSegmentIndex] ?? "").toLowerCase() ===
    options.platformPathSegment
  );
}

/**
 * BR-25 / SEC-14 / SEC-15 route classification (audit M-9).
 *
 * Consults the explicit rule table in {@link DEFAULT_PEP_OPTIONS} (first
 * match wins, `{id}` matches one segment) after the structural platform
 * rule. A path matching no rule is `unclassified` — the gate treats that
 * exactly like `confidential` for Institutional/Platform Admin contexts, so
 * an unknown route can never default to non-confidential.
 */
export function classifyRouteConfidentiality(
  path: string,
  options: PepOptions,
): "confidential" | "non_confidential" | "unclassified" {
  if (isPlatformAdminPath(path, options)) {
    return "non_confidential";
  }
  const pathSegments = segmentsOf(path);
  for (const rule of options.routeClassificationRules) {
    if (
      rule.maxSegments !== undefined &&
      pathSegments.length > rule.maxSegments
    ) {
      continue;
    }
    if (matchesPrefix(pathSegments, rule.prefix)) {
      return rule.classification;
    }
  }
  return "unclassified";
}

/**
 * `true` only for routes explicitly classified as confidential. Prefer
 * {@link classifyRouteConfidentiality} in gate code: `false` here also
 * covers unclassified routes, which must still deny admin contexts.
 */
export function isConfidentialAcademicPath(
  path: string,
  options: PepOptions,
): boolean {
  return classifyRouteConfidentiality(path, options) === "confidential";
}

/** Prefix match: every rule segment equals the path segment at the same index. */
function matchesPrefix(pathSegments: readonly string[], prefix: string): boolean {
  const ruleSegments = segmentsOf(prefix);
  if (ruleSegments.length > pathSegments.length) {
    return false;
  }
  return ruleSegments.every((segment, index) => {
    if (segment === "{id}") {
      return true;
    }
    return segment.toLowerCase() === (pathSegments[index] ?? "").toLowerCase();
  });
}

/** FR-244: billing / renewal / data-export routes an IA must always reach. */
export function isBillingRenewalPath(path: string, options: PepOptions): boolean {
  return matchesSegmentSubstrings(path, options.billingPathSegments);
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

function asString(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (Array.isArray(value) && typeof value[0] === "string") {
    return value[0].trim();
  }
  return undefined;
}

/**
 * Collects every institution id the request explicitly names — path segment
 * (`/institutions/{id}`), route params, query string, and JSON body — so a
 * tenant mismatch can be denied before any data query runs (AC-F66-01,
 * SEC-09). Record-level isolation stays with RLS; this catches the explicit
 * cross-tenant address.
 */
export function collectTargetInstitutionIds(input: {
  path: string;
  params: Record<string, unknown>;
  query: unknown;
  body: unknown;
}): string[] {
  const targets = new Set<string>();

  const pathPattern =
    /\/institutions\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
  for (const match of input.path.matchAll(pathPattern)) {
    const id = match[1];
    if (id !== undefined) {
      targets.add(id.toLowerCase());
    }
  }

  const fromRecord = (record: unknown): void => {
    if (record === null || typeof record !== "object") {
      return;
    }
    const entries = record as Record<string, unknown>;
    for (const key of ["institution_id", "institutionId"]) {
      const value = asString(entries[key]);
      if (value !== undefined && isUuid(value)) {
        targets.add(value.toLowerCase());
      }
    }
  };

  fromRecord(input.params);
  fromRecord(input.query);
  fromRecord(input.body);

  return [...targets];
}

// ---------------------------------------------------------------------------
// Gate 1 — server-side session validity (SEC-07, FR-227)
// ---------------------------------------------------------------------------

/**
 * `AuthService.resolveSession` already enforces absolute expiry, Redis↔PG
 * agreement, and the *stored* inactivity deadline. This gate adds the policy
 * cross-check: the session's inactivity window must satisfy the currently
 * configured per-role window, so a state whose window was written under an
 * older (or tampered) configuration can never outlive the policy (SEC-07).
 */
export function evaluateSessionWindow(
  context: AuthSessionContext,
  config: AuthConfig,
): void {
  const policyWindow = inactivityTimeoutMinutesFor(config, context.activeRole);
  const sessionWindow = context.inactivityTimeoutMinutes;

  if (
    !Number.isFinite(sessionWindow) ||
    sessionWindow <= 0 ||
    sessionWindow > policyWindow
  ) {
    throw denial(
      ERROR_CODES.UNAUTHORIZED_SESSION,
      "session",
      "The session's inactivity window does not satisfy the configured policy for this role. Please sign in again.",
    );
  }
}

// ---------------------------------------------------------------------------
// Gate 2 — active role context (FR-047, F-65, REST §1.1)
// ---------------------------------------------------------------------------

/**
 * The `X-Clario-Active-Role` header must mirror the session's persisted
 * active role; it never *selects* a different role — switching is F-65 and
 * persists through `PUT /auth/session/context`. With multiple assigned roles
 * the header is mandatory so the request cannot fall back to an unintended
 * context; with a single role the session's role is authoritative.
 */
export function evaluateActiveRole(
  context: AuthSessionContext,
  activeRoleHeader: string | undefined,
): void {
  const header = activeRoleHeader?.trim();

  if (header === undefined || header.length === 0) {
    if (context.assignedRoles.length > 1) {
      throw denial(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "role",
        "This account holds multiple roles; send X-Clario-Active-Role, or switch the active role via PUT /api/v1/auth/session/context.",
      );
    }
    return;
  }

  const validRole = (Object.values(RoleCode) as string[]).includes(header);
  if (
    !validRole ||
    !context.assignedRoles.includes(header as RoleCode) ||
    header !== context.activeRole
  ) {
    throw denial(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "role",
      "X-Clario-Active-Role must match the session's active role; switch roles via PUT /api/v1/auth/session/context.",
      [{ field: CLARIO_HTTP_HEADERS.ACTIVE_ROLE, message: "Active role mismatch." }],
    );
  }
}

// ---------------------------------------------------------------------------
// Gate 2b — platform-admin path boundary (FR-230, AC-F01-04)
// ---------------------------------------------------------------------------

/**
 * Every `/api/v1/platform/...` route is a Platform Admin surface (REST §3).
 * An authenticated Institutional Admin or Project Coordinator must be denied
 * with `403 OUT_OF_ASSIGNMENT_SCOPE` before any handler runs, while a
 * Platform Admin session proceeds to the MFA gate (SEC-06). This is a pure
 * path/role check: it deliberately runs *before* `evaluateMfa` so a platform
 * admin without verified MFA still receives `MFA_ENROLLMENT_REQUIRED` rather
 * than a scope denial.
 */
export function evaluatePlatformAdminPath(
  context: AuthSessionContext,
  path: string,
  options: PepOptions = DEFAULT_PEP_OPTIONS,
): void {
  if (!isPlatformAdminPath(path, options)) {
    return;
  }
  if (context.activeRole !== RoleCode.PLATFORM_ADMIN) {
    throw denial(
      ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
      "role",
      "Platform administration routes require an active PLATFORM_ADMIN role (FR-230, AC-F01-04).",
    );
  }
}

// ---------------------------------------------------------------------------
// Gate 3 — MFA (SEC-06, FR-048, FR-222)
// ---------------------------------------------------------------------------

/**
 * Enforces the same rule as `AuthService.assertMfaSatisfied` but with the
 * The F-66 contract mandates `MFA_ENROLLMENT_REQUIRED` for this denial —
 * the same domain code the auth flow's `assertMfaSatisfied` throws (REST
 * contract §1.3); `MFA_CHALLENGE_REQUIRED` is only the `next_step` value.
 * Kept here rather
 * than delegated so the gate stays a pure, unit-testable function.
 */
export function evaluateMfa(context: AuthSessionContext): void {
  const mandatory =
    context.mfaRequired || MANDATORY_MFA_ROLES.includes(context.activeRole);

  if (mandatory && !context.mfaVerified) {
    throw denial(
      ERROR_CODES.MFA_ENROLLMENT_REQUIRED,
      "mfa",
      "MFA enrollment and verification are required for this role before this request can be processed.",
    );
  }
}

// ---------------------------------------------------------------------------
// Gate 4 — tenant boundary + coordinator scope + confidentiality
// ---------------------------------------------------------------------------

export interface TenantScopeInput {
  context: AuthSessionContext;
  path: string;
  params: Record<string, unknown>;
  query: unknown;
  body: unknown;
  coordinatorAppointmentHeader: string | undefined;
  options: PepOptions;
}

function scopeDenied(
  detail: string,
  field?: string,
): AppError {
  return denial(
    ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
    "tenant_scope",
    detail,
    field !== undefined
      ? [{ field, message: detail }]
      : undefined,
  );
}

/**
 * Builds the `TenantContext` the request will bind to every database
 * transaction, denying before construction:
 *
 * 1. **Cross-tenant address** (BR-01, SEC-09, AC-F66-01): any explicitly
 *    named institution id must equal the session's institution. Platform
 *    Admin sessions (`institutionId === null`) are exempt — cross-tenant
 *    administration is their purpose.
 * 2. **Coordinator scope** (BR-03, REST §1.1): `X-Clario-Coordinator-
 *    Appointment-Id` is mandatory whenever the active role is
 *    `PROJECT_COORDINATOR` *or* the path is a coordinator route, and must
 *    equal the session's active appointment.
 *
 * Confidentiality is a sibling check — {@link evaluateConfidentiality}.
 */
export function buildTenantContext(input: TenantScopeInput): TenantContext {
  const { context, path, options } = input;
  const isPlatformAdmin = context.activeRole === RoleCode.PLATFORM_ADMIN;

  if (!isPlatformAdmin && context.institutionId === null) {
    throw scopeDenied(
      "This session has no institutional scope; it cannot address tenant resources (BR-01).",
      "institutionId",
    );
  }

  const targets = collectTargetInstitutionIds({
    path,
    params: input.params,
    query: input.query,
    body: input.body,
  });
  if (!isPlatformAdmin) {
    const sessionInstitution = (context.institutionId ?? "").toLowerCase();
    if (targets.some((target) => target !== sessionInstitution)) {
      throw scopeDenied(
        "The addressed institution is outside this session's tenant boundary (SEC-09).",
        "institution_id",
      );
    }
  }

  const coordinatorRoute =
    isCoordinatorPath(path, options) ||
    context.activeRole === RoleCode.PROJECT_COORDINATOR;
  const appointmentHeader = input.coordinatorAppointmentHeader?.trim();

  if (coordinatorRoute) {
    if (appointmentHeader === undefined || !isUuid(appointmentHeader)) {
      throw scopeDenied(
        "BR-03: coordinator requests must carry X-Clario-Coordinator-Appointment-Id bound to one appointment.",
        CLARIO_HTTP_HEADERS.COORDINATOR_APPOINTMENT_ID,
      );
    }
    const activeAppointmentId =
      context.activeCoordinatorScope?.appointmentId.toLowerCase();
    if (activeAppointmentId !== appointmentHeader.toLowerCase()) {
      throw scopeDenied(
        "X-Clario-Coordinator-Appointment-Id must equal the session's active coordinator appointment (BR-03).",
        CLARIO_HTTP_HEADERS.COORDINATOR_APPOINTMENT_ID,
      );
    }
  }

  const tenantContext: TenantContext = {
    institutionId: context.institutionId,
    isPlatformAdmin,
    activeRole: context.activeRole,
    coordinatorAppointmentId:
      context.activeRole === RoleCode.PROJECT_COORDINATOR
        ? (context.activeCoordinatorScope?.appointmentId ?? null)
        : null,
  };

  // Same validation `withTenantTransaction` applies, surfaced at the gate so
  // an inconsistent session fails with a documented RFC 9457 code before a
  // connection is ever checked out.
  const parsed = TenantContextSchema.safeParse(tenantContext);
  if (!parsed.success) {
    throw scopeDenied(
      "The session scope cannot be bound to this request (BR-01, BR-03).",
      parsed.error.issues[0]?.path.join(".") ?? "context",
    );
  }
  return parsed.data;
}

/**
 * BR-25 / SEC-14 / SEC-15: Institutional Admins and Platform Admins are
 * blocked from confidential academic records — proposals, submissions,
 * documents, discussions, assessments, grades, results, feedback — while
 * non-confidential metadata and every route of the other four roles stay
 * reachable.
 *
 * The decision is keyed on the **full assigned-role set**, not the active
 * role (M-10): BR-25 blocks these accounts unconditionally, so a dual-role
 * admin who switches `activeRole` to an academic role must not shed the
 * block.
 */
export function evaluateConfidentiality(
  context: AuthSessionContext,
  path: string,
  options: PepOptions,
): void {
  const holdsBlockedAdminRole = context.assignedRoles.some((role) =>
    CONFIDENTIALITY_BLOCKED_ADMIN_ROLES.includes(role),
  );
  if (!holdsBlockedAdminRole) {
    return;
  }
  // Fail closed (M-9): only an explicit `non_confidential` classification
  // lets an admin context through; `confidential` AND `unclassified` deny.
  if (classifyRouteConfidentiality(path, options) === "non_confidential") {
    return;
  }
  throw denial(
    ERROR_CODES.CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED,
    "tenant_scope",
    "Institutional and Platform Admins are blocked from confidential academic records (BR-25, SEC-14, SEC-15).",
  );
}

// ---------------------------------------------------------------------------
// Gate 5 — subscription permission policy (F-70, FR-243–FR-245, OD-06)
// ---------------------------------------------------------------------------

const WRITE_METHODS: ReadonlySet<string> = new Set([
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

function isReadMethod(method: string): boolean {
  return !WRITE_METHODS.has(method.toUpperCase());
}

function subscriptionDetail(status: SubscriptionStatus): string {
  switch (status) {
    case SubscriptionStatus.EXPIRED:
      return "The institution's subscription has expired; renew to resume write operations. Read-only access is preserved (FR-244).";
    case SubscriptionStatus.PENDING_PAYMENT:
      return "The institution's subscription is pending payment; complete the payment to resume write operations (OD-06).";
    case SubscriptionStatus.CANCELLED:
      return "The institution's subscription is cancelled; renew to resume write operations (OD-06).";
    default:
      return "The institution's subscription does not permit this operation (FR-243).";
  }
}

/**
 * FR-243/FR-244 with the OD-06 defaults: `ACTIVE` and `GRACE_PERIOD` allow
 * everything (grace keeps full academic access plus an admin warning);
 * `EXPIRED`, `PENDING_PAYMENT` and `CANCELLED` block **writes only** — reads
 * and data export stay available so nothing is lost. Platform Admin sessions
 * and an Institutional Admin's billing/renewal/data-export routes are always
 * reachable so renewal can actually happen. `null` means the institution has
 * no subscription row yet (F-03), so no policy is enforced until one is
 * assigned; login/session resolution populate the real status otherwise.
 */
export function evaluateSubscription(
  context: AuthSessionContext,
  input: { method: string; path: string; options: PepOptions },
): void {
  if (context.institutionId === null) {
    // Platform Admin sessions are not bound to an institutional subscription.
    return;
  }

  const status = context.subscriptionStatus;
  if (
    status === null ||
    status === SubscriptionStatus.ACTIVE ||
    status === SubscriptionStatus.GRACE_PERIOD
  ) {
    return;
  }

  if (isReadMethod(input.method)) {
    return;
  }

  if (
    context.activeRole === RoleCode.INSTITUTIONAL_ADMIN &&
    isBillingRenewalPath(input.path, input.options)
  ) {
    return;
  }

  throw denial(
    ERROR_CODES.SUBSCRIPTION_EXPIRED_RESTRICTED,
    "subscription",
    subscriptionDetail(status),
  );
}
