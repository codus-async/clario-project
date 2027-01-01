import type { DocumentedErrorCode } from "../../errors/error-codes.js";
import type { AuthConfig } from "../auth/auth.config.js";
import type {
  AuthSessionContext,
  SessionCredential,
} from "../auth/auth.types.js";

/**
 * Minimal session-resolution port the F-66 Policy Enforcement Point needs
 * from F-64. `AuthService` satisfies it structurally; tests substitute a
 * stub so the five gates can be exercised without Redis.
 */
export interface PepSessionPort {
  resolveSession(credential: SessionCredential): Promise<AuthSessionContext>;
}

/** Which of the five documented gates produced a denial (F-66, architecture §4.3). */
export type PepGate =
  | "session"
  | "role"
  | "mfa"
  | "tenant_scope"
  | "subscription";

/**
 * Security event emitted on every PEP denial (FR-231: unauthorized attempts
 * are recorded as security events for F-82). The default wiring appends an
 * F-82 audit record (and logs); tests substitute a collecting sink.
 */
export interface PepSecurityEvent {
  gate: PepGate;
  code: DocumentedErrorCode;
  requestId: string;
  method: string;
  path: string;
  userId: string | null;
  institutionId: string | null;
  activeRole: string | null;
  ip: string | null;
  detail: string;
}

/**
 * Sink for PEP denial events. May be asynchronous (the audit-backed sink
 * writes to PostgreSQL); the middleware awaits it before rendering the
 * denial, and a sink failure never turns the denial into a 500.
 */
export type PepSecurityEventSink = (
  event: PepSecurityEvent,
) => void | Promise<void>;

/**
 * Route-classification knobs for gates 4 and 5. Defaults mirror the specs
 * (BR-03 coordinator scope, BR-25/SEC-14 confidentiality, FR-244 billing
 * carve-out) and are overridable so future route renames do not require
 * policy edits.
 */
export interface PepOptions {
  /**
   * Paths under this prefix are enforced (default `/api/v1`). Paths outside
   * it — `/health`, static assets — never reach the gates.
   */
  enforcePathPrefix: string;
  /**
   * Path prefixes skipped by every gate (default `/api/v1/auth`): the F-64
   * login/MFA/session flows must stay reachable for unauthenticated and
   * `PRE_MFA` sessions (F-65).
   */
  exemptPathPrefixes: readonly string[];
  /** Prefix that marks coordinator-scoped routes (BR-03, default `/api/v1/coordinator`). */
  coordinatorPathPrefix: string;
  /**
   * Explicit route-classification table consulted by gate 4b (BR-25,
   * SEC-14/SEC-15, audit M-9). Rules are evaluated in order — first match
   * wins — as path *prefixes* (`{id}` matches exactly one arbitrary
   * segment). A path matching no rule is **unclassified** and denies
   * Institutional/Platform Admin contexts (fail-closed); it never defaults
   * to non-confidential.
   */
  routeClassificationRules: readonly RouteClassificationRule[];
  /**
   * Lowercase substrings that mark billing/renewal/data-export routes, which
   * an Institutional Admin must keep reaching while the subscription is
   * expired (FR-244).
   */
  billingPathSegments: readonly string[];
  /**
   * Path segment that marks Platform Admin surfaces (`platform`): those are
   * administrative routes, never classified as confidential academic records.
   */
  platformPathSegment: string;
}

/**
 * One entry of the gate-4b route-classification table. `prefix` is a path
 * prefix in which `{id}` matches exactly one arbitrary segment; `basis`
 * records the requirement the classification rests on so the table can be
 * reviewed without reading the gate.
 */
export interface RouteClassificationRule {
  readonly prefix: string;
  readonly classification: "confidential" | "non_confidential";
  readonly basis: string;
  /**
   * Optional depth cap (Slice 4 Step 6 F-18 sweep): the rule matches
   * only paths with at most this many segments. The `/api/v1/projects`
   * metadata rule uses it so an unknown deeper record route
   * (`/projects/{id}/<anything>`) cannot inherit the non-confidential
   * metadata classification — it falls through to unclassified and
   * denies admin contexts (fail-closed, M-9).
   */
  readonly maxSegments?: number;
}

export interface PepDependencies {
  session: PepSessionPort;
  authConfig: AuthConfig;
  /** Defaults to a pino-backed sink when omitted. */
  securityEvents?: PepSecurityEventSink;
  options?: Partial<PepOptions>;
}
