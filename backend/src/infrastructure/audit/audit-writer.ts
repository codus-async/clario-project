import { isIP } from "node:net";

import { z } from "zod";

import type { Prisma, PrismaClient } from "../../generated/prisma/client.js";
import { prisma } from "../database/prisma.js";

/**
 * Append-only audit writer (F-82, FR-279–FR-282, AGENTS.md §3.5).
 *
 * Every administrative mutation and critical academic decision records one
 * immutable `audit_logs` row. The writer is deliberately a thin, strict
 * insert:
 *
 * - The **hash chain is computed by the database**, not here. The
 *   `compute_audit_hash_before_insert` trigger takes a transaction-scoped
 *   advisory lock per institution (the all-zero UUID scope for platform-level
 *   rows), reads the current chain tip, and overwrites `previous_row_hash`
 *   and `row_integrity_hash`. Application code therefore cannot fork the
 *   chain or forge a link, and concurrent writers in the same institution
 *   serialize on the advisory lock instead of racing the tip read. The
 *   placeholder hash sent on insert exists only because the column is
 *   `NOT NULL`; the trigger always replaces it.
 * - Immutability is likewise enforced below this layer: a `BEFORE UPDATE OR
 *   DELETE` trigger raises `TAMPER_PROTECTION_VIOLATION`, and
 *   `clario_app_role` has no UPDATE/DELETE grant on the table. This module
 *   exposes no update or delete path at all.
 * - `audit_logs` is not one of the forced-RLS tenant tables (platform-level
 *   rows carry a NULL `institution_id`), so the insert runs on whatever
 *   transaction the caller supplies. Callers performing a tenant mutation
 *   pass their `withTenantTransaction` client so the audit row commits or
 *   rolls back **with** the mutation it describes; the insert still succeeds
 *   under `clario_app_role`, which holds SELECT/INSERT on the table.
 */

export const AUDIT_OUTCOMES = ["SUCCESS", "DENIED", "FAILED"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

/**
 * F-01/F-02 administrative action codes recorded in `audit_logs` (FR-281).
 * The F-82 catalog stores `action_code` as free text; these constants keep
 * the platform and billing modules from scattering string literals. (Moved
 * here from the F-01 branch's duplicate `audit-log.ts` helper when that stack
 * was rebased onto the Step 0 audit writer — one writer, one catalog.)
 */
export const AUDIT_ACTIONS = {
  INSTITUTION_CREATED: "INSTITUTION_CREATED",
  INSTITUTION_METADATA_UPDATED: "INSTITUTION_METADATA_UPDATED",
  INSTITUTION_STATUS_CHANGED: "INSTITUTION_STATUS_CHANGED",
  INSTITUTION_ARCHIVE_EXPORT_REQUESTED: "INSTITUTION_ARCHIVE_EXPORT_REQUESTED",
  PLAN_CREATED: "PLAN_CREATED",
  PLAN_UPDATED: "PLAN_UPDATED",
  PLAN_ARCHIVED: "PLAN_ARCHIVED",
  PLATFORM_ADMIN_BOOTSTRAPPED: "PLATFORM_ADMIN_BOOTSTRAPPED",
  PLATFORM_ADMIN_INVITED: "PLATFORM_ADMIN_INVITED",
  PLATFORM_ADMIN_DEACTIVATED: "PLATFORM_ADMIN_DEACTIVATED",
  SUBSCRIPTION_ASSIGNED: "SUBSCRIPTION_ASSIGNED",
  SUBSCRIPTION_PLAN_SELECTED: "SUBSCRIPTION_PLAN_SELECTED",
  SUBSCRIPTION_STATUS_CHANGED: "SUBSCRIPTION_STATUS_CHANGED",
  SUBSCRIPTION_BILLING_PROFILE_UPDATED:
    "SUBSCRIPTION_BILLING_PROFILE_UPDATED",
  GRACE_PERIOD_SETTINGS_UPDATED: "GRACE_PERIOD_SETTINGS_UPDATED",
  GRACE_PERIOD_OVERRIDE_UPDATED: "GRACE_PERIOD_OVERRIDE_UPDATED",
  // F-09–F-12 institutional structure (Module B, BR-28).
  INSTITUTION_TIMEZONE_UPDATED: "INSTITUTION_TIMEZONE_UPDATED",
  FACULTY_CREATED: "FACULTY_CREATED",
  FACULTY_UPDATED: "FACULTY_UPDATED",
  FACULTY_ARCHIVED: "FACULTY_ARCHIVED",
  DEPARTMENT_CREATED: "DEPARTMENT_CREATED",
  DEPARTMENT_UPDATED: "DEPARTMENT_UPDATED",
  DEPARTMENT_ARCHIVED: "DEPARTMENT_ARCHIVED",
  PROGRAMME_CREATED: "PROGRAMME_CREATED",
  PROGRAMME_UPDATED: "PROGRAMME_UPDATED",
  PROGRAMME_ARCHIVED: "PROGRAMME_ARCHIVED",
  ACADEMIC_SESSION_CREATED: "ACADEMIC_SESSION_CREATED",
  ACADEMIC_SESSION_ACTIVATED: "ACADEMIC_SESSION_ACTIVATED",
  ACADEMIC_SESSION_CLOSED: "ACADEMIC_SESSION_CLOSED",
  // F-13 institutional user lifecycle (Module B, BR-28).
  INSTITUTIONAL_USER_CREATED: "INSTITUTIONAL_USER_CREATED",
  INSTITUTIONAL_USER_UPDATED: "INSTITUTIONAL_USER_UPDATED",
  INSTITUTIONAL_USER_DEACTIVATED: "INSTITUTIONAL_USER_DEACTIVATED",
  INSTITUTIONAL_USER_RECOVERY_ASSISTED:
    "INSTITUTIONAL_USER_RECOVERY_ASSISTED",
  INSTITUTIONAL_USERS_BULK_IMPORTED: "INSTITUTIONAL_USERS_BULK_IMPORTED",
  // F-14 institutional role assignment (Module B, BR-28).
  INSTITUTIONAL_USER_ROLES_UPDATED: "INSTITUTIONAL_USER_ROLES_UPDATED",
  // F-15/F-16 coordinator appointments + supervisor records (Module B, BR-28).
  COORDINATOR_APPOINTED: "COORDINATOR_APPOINTED",
  COORDINATOR_APPOINTMENT_REVOKED: "COORDINATOR_APPOINTMENT_REVOKED",
  SUPERVISOR_RECORD_CREATED: "SUPERVISOR_RECORD_CREATED",
  SUPERVISOR_RECORD_UPDATED: "SUPERVISOR_RECORD_UPDATED",
  // Slice 4 project registration and allocation (Modules C/D, FR-280).
  // Registered in Step 0 ahead of their producers (Steps 1–6); payloads
  // carry IDs/status/counts only, never topic or feedback text.
  COHORT_REGISTRATION_CREATED: "COHORT_REGISTRATION_CREATED",
  COHORT_REGISTRATION_UPDATED: "COHORT_REGISTRATION_UPDATED",
  COHORT_REGISTRATION_REMOVED: "COHORT_REGISTRATION_REMOVED",
  COHORT_REGISTRATIONS_BULK_IMPORTED: "COHORT_REGISTRATIONS_BULK_IMPORTED",
  INDIVIDUAL_PROJECT_ALLOCATED: "INDIVIDUAL_PROJECT_ALLOCATED",
  PROJECT_GROUP_CREATED: "PROJECT_GROUP_CREATED",
  PROJECT_GROUP_SUBMITTER_UPDATED: "PROJECT_GROUP_SUBMITTER_UPDATED",
  PROJECT_GROUP_MEMBERSHIP_ADJUSTED: "PROJECT_GROUP_MEMBERSHIP_ADJUSTED",
  TOPIC_PROPOSAL_SUBMITTED: "TOPIC_PROPOSAL_SUBMITTED",
  TOPIC_PROPOSAL_DECIDED: "TOPIC_PROPOSAL_DECIDED",
  TOPIC_ALTERNATIVE_RESPONDED: "TOPIC_ALTERNATIVE_RESPONDED",
  SUPERVISOR_ASSIGNED: "SUPERVISOR_ASSIGNED",
  SUPERVISOR_REASSIGNED: "SUPERVISOR_REASSIGNED",
  // Slice 5 workspace/submissions/deadlines (Modules E–H, FR-280).
  // Registered in Step 0 ahead of their producers (Steps 1–8); payloads
  // carry IDs/status/counts/values only — never filenames, document,
  // feedback or discussion content.
  DOCUMENT_STORED: "DOCUMENT_STORED",
  DOCUMENT_DOWNLOADED: "DOCUMENT_DOWNLOADED",
  DOCUMENT_DOWNLOAD_DENIED: "DOCUMENT_DOWNLOAD_DENIED",
  MILESTONE_CONFIGURED: "MILESTONE_CONFIGURED",
  MILESTONE_UPDATED: "MILESTONE_UPDATED",
  MILESTONE_DELETED: "MILESTONE_DELETED",
  PROGRAMME_GUIDELINES_UPDATED: "PROGRAMME_GUIDELINES_UPDATED",
  SUBMISSION_VERSION_CREATED: "SUBMISSION_VERSION_CREATED",
  SUBMISSION_REVIEWED: "SUBMISSION_REVIEWED",
  DISCUSSION_ENTRY_POSTED: "DISCUSSION_ENTRY_POSTED",
  SHARED_DOCUMENT_CREATED: "SHARED_DOCUMENT_CREATED",
  SHARED_DOCUMENT_REVISED: "SHARED_DOCUMENT_REVISED",
  SHARED_DOCUMENT_ARCHIVED: "SHARED_DOCUMENT_ARCHIVED",
  EXTENSION_REQUESTED: "EXTENSION_REQUESTED",
  EXTENSION_RECOMMENDED: "EXTENSION_RECOMMENDED",
  EXTENSION_DECIDED: "EXTENSION_DECIDED",
  LATE_PENALTY_POLICY_UPDATED: "LATE_PENALTY_POLICY_UPDATED",
  LATE_PENALTY_OVERRIDDEN: "LATE_PENALTY_OVERRIDDEN",
  DEADLINE_REMINDER_DISPATCHED: "DEADLINE_REMINDER_DISPATCHED",
  MILESTONE_OVERDUE_DETECTED: "MILESTONE_OVERDUE_DETECTED",
  // Slice 6 examination/assessment/results (F-46–F-62). IDs, scores
  // and status only — never feedback/comment text (FR-188/FR-190).
  ASSESSMENT_STRUCTURE_UPDATED: "ASSESSMENT_STRUCTURE_UPDATED",
  EXAMINATION_PANEL_CREATED: "EXAMINATION_PANEL_CREATED",
  EXAMINER_APPOINTED: "EXAMINER_APPOINTED",
  EXAMINER_REMOVED: "EXAMINER_REMOVED",
  DEFENCE_SCHEDULED: "DEFENCE_SCHEDULED",
  DEFENCE_RESCHEDULED: "DEFENCE_RESCHEDULED",
  DEFENCE_CANCELLED: "DEFENCE_CANCELLED",
  DEFENCE_COMPLETED: "DEFENCE_COMPLETED",
  EXAMINER_ASSESSMENT_DRAFT_SAVED: "EXAMINER_ASSESSMENT_DRAFT_SAVED",
  EXAMINER_ASSESSMENT_SUBMITTED: "EXAMINER_ASSESSMENT_SUBMITTED",
  EXAMINER_ASSESSMENT_EDITED: "EXAMINER_ASSESSMENT_EDITED",
  SUPERVISOR_ASSESSMENT_DRAFT_SAVED: "SUPERVISOR_ASSESSMENT_DRAFT_SAVED",
  SUPERVISOR_ASSESSMENT_SUBMITTED: "SUPERVISOR_ASSESSMENT_SUBMITTED",
  SUPERVISOR_ASSESSMENT_EDITED: "SUPERVISOR_ASSESSMENT_EDITED",
  RESULT_CONSOLIDATED: "RESULT_CONSOLIDATED",
  RESULT_CONSOLIDATION_INVALIDATED: "RESULT_CONSOLIDATION_INVALIDATED",
  ASSESSMENT_REMINDER_SENT: "ASSESSMENT_REMINDER_SENT",
  RESULT_APPROVED: "RESULT_APPROVED",
  RESULT_PUBLISHED: "RESULT_PUBLISHED",
} as const;

export type AuditActionCode =
  (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

/** Replaced by the hash-chain trigger on every insert; never persisted. */
const PLACEHOLDER_ROW_HASH = "0".repeat(64);

/** JSON snapshot of an entity state, as stored in the `*_state_jsonb` columns. */
export type AuditStateSnapshot =
  | string
  | number
  | boolean
  | null
  | AuditStateSnapshot[]
  | { [key: string]: AuditStateSnapshot };

const jsonValueSchema: z.ZodType<AuditStateSnapshot> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);

const auditRecordInputSchema = z.object({
  institutionId: z.uuid().nullable().optional(),
  programmeId: z.uuid().nullable().optional(),
  academicSessionId: z.uuid().nullable().optional(),
  projectId: z.uuid().nullable().optional(),
  actorUserId: z.uuid().nullable().optional(),
  /** Role code of the actor, or a system actor name (e.g. `SYSTEM`). */
  actorRole: z.string().min(1).max(50),
  actorIp: z
    .string()
    .refine((value) => isIP(value) !== 0, "actorIp must be an IP address")
    .nullable()
    .optional(),
  /** Standardized event code, e.g. `INSTITUTION_CREATED`. */
  actionCode: z.string().min(1).max(100),
  /**
   * Marks before/after snapshots that carry confidential academic content
   * (BR-25); scoped audit views redact them for administrators (FR-283).
   */
  isConfidentialAcademicPayload: z.boolean().optional(),
  targetEntityType: z.string().min(1).max(80),
  targetEntityId: z.uuid(),
  previousState: jsonValueSchema.nullable().optional(),
  resultingState: jsonValueSchema.nullable().optional(),
  justificationReason: z.string().nullable().optional(),
  outcome: z.enum(AUDIT_OUTCOMES),
});

export type AuditRecordInput = z.infer<typeof auditRecordInputSchema>;

/** The persisted row's identity and chain links, as computed by the trigger. */
export interface AuditRecord {
  id: string;
  sequenceNum: bigint;
  institutionId: string | null;
  previousRowHash: string | null;
  rowIntegrityHash: string;
  createdAt: Date;
}

/** Raised when an audit record fails validation before it reaches the DB. */
export class AuditRecordValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuditRecordValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

function validateInput(input: AuditRecordInput): AuditRecordInput {
  const parsed = auditRecordInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new AuditRecordValidationError(
      `Invalid audit record: ${parsed.error.issues
        .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.data;
}

/**
 * Appends one audit record inside the caller's transaction. This is the
 * entry point feature modules use so the audit row is atomic with the
 * mutation it describes (FR-281); if the surrounding transaction rolls back,
 * no orphan audit row survives.
 */
export async function appendAuditRecord(
  tx: Prisma.TransactionClient,
  input: AuditRecordInput,
): Promise<AuditRecord> {
  const record = validateInput(input);

  const created = await tx.audit_logs.create({
    data: {
      institution_id: record.institutionId ?? null,
      programme_id: record.programmeId ?? null,
      academic_session_id: record.academicSessionId ?? null,
      project_id: record.projectId ?? null,
      actor_user_id: record.actorUserId ?? null,
      actor_role: record.actorRole,
      actor_ip: record.actorIp ?? null,
      action_code: record.actionCode,
      is_confidential_academic_payload:
        record.isConfidentialAcademicPayload ?? false,
      target_entity_type: record.targetEntityType,
      target_entity_id: record.targetEntityId,
      // Omitted snapshots stay SQL NULL; there is no "JSON null" snapshot.
      ...(record.previousState !== undefined && record.previousState !== null
        ? {
            previous_state_jsonb:
              record.previousState as Prisma.InputJsonValue,
          }
        : {}),
      ...(record.resultingState !== undefined &&
      record.resultingState !== null
        ? {
            resulting_state_jsonb:
              record.resultingState as Prisma.InputJsonValue,
          }
        : {}),
      justification_reason: record.justificationReason ?? null,
      outcome: record.outcome,
      // Both hash columns are overwritten by the BEFORE INSERT trigger.
      previous_row_hash: null,
      row_integrity_hash: PLACEHOLDER_ROW_HASH,
    },
    select: {
      id: true,
      sequence_num: true,
      institution_id: true,
      previous_row_hash: true,
      row_integrity_hash: true,
      created_at: true,
    },
  });

  return {
    id: created.id,
    sequenceNum: created.sequence_num,
    institutionId: created.institution_id,
    previousRowHash: created.previous_row_hash,
    rowIntegrityHash: created.row_integrity_hash,
    createdAt: created.created_at,
  };
}

/**
 * Standalone audit writer for events that have no surrounding business
 * transaction — security events such as PEP denials (FR-279 item 6), where
 * the denied request by definition never opened a tenant transaction.
 */
export class AuditWriter {
  private readonly client: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.client = client;
  }

  /** Appends a record in its own transaction. */
  async append(input: AuditRecordInput): Promise<AuditRecord> {
    return this.client.$transaction((tx) => appendAuditRecord(tx, input));
  }

  /** Appends a record inside the caller's transaction. */
  async appendInTransaction(
    tx: Prisma.TransactionClient,
    input: AuditRecordInput,
  ): Promise<AuditRecord> {
    return appendAuditRecord(tx, input);
  }
}
