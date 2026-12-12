import { RoleCode } from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";

/**
 * F-01/F-02 administrative action codes recorded in `audit_logs` (FR-281).
 * The F-82 catalog stores `action_code` as free text; these constants keep the
 * platform and billing modules from scattering string literals.
 */
export const AUDIT_ACTIONS = {
  INSTITUTION_CREATED: "INSTITUTION_CREATED",
  INSTITUTION_METADATA_UPDATED: "INSTITUTION_METADATA_UPDATED",
  INSTITUTION_STATUS_CHANGED: "INSTITUTION_STATUS_CHANGED",
  INSTITUTION_ARCHIVE_EXPORT_REQUESTED: "INSTITUTION_ARCHIVE_EXPORT_REQUESTED",
  PLAN_CREATED: "PLAN_CREATED",
  PLAN_UPDATED: "PLAN_UPDATED",
  PLAN_ARCHIVED: "PLAN_ARCHIVED",
} as const;

export type AuditActionCode =
  (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];

/** `audit_logs.outcome` CHECK constraint values. */
export type AuditOutcome = "SUCCESS" | "DENIED" | "FAILED";

export interface WriteAuditLogInput {
  /** Acting user; nullable for system-driven entries. */
  actorUserId: string | null;
  actorRole: RoleCode;
  /** Source IP as seen by the API; `null`/omitted when unavailable. */
  actorIp?: string | null;
  /** Tenant the entry is bound to; `null` for platform-level events. */
  institutionId: string | null;
  programmeId?: string | null;
  academicSessionId?: string | null;
  projectId?: string | null;
  actionCode: AuditActionCode | (string & {});
  targetEntityType: string;
  targetEntityId: string;
  /** Previous values, stored as JSONB; omitted when there is no prior state. */
  previousState?: Prisma.InputJsonValue | null;
  /** Resulting values, stored as JSONB; omitted when there is no new state. */
  resultingState?: Prisma.InputJsonValue | null;
  justificationReason?: string | null;
  outcome: AuditOutcome;
  /** Marks entries whose payload is confidential academic data (BR-25). */
  isConfidentialAcademicPayload?: boolean;
}

export interface WriteAuditLogResult {
  id: string;
  sequenceNum: bigint;
}

/**
 * Appends one audit row inside the caller's transaction (FR-281, F-82).
 *
 * This is a **plain INSERT**: `sequence_num`, `previous_row_hash` and
 * `row_integrity_hash` are owned by the database
 * (`audit_logs.sequence_num BIGSERIAL` + the `trg_compute_audit_hash_chain`
 * BEFORE INSERT trigger). Writing those columns here would corrupt the
 * per-institution hash chain, so they are never set. `audit_logs` is
 * append-only — there is intentionally no UPDATE/DELETE path.
 *
 * The write must run inside `withTenantTransaction`/`withInstitutionScopeTransaction`
 * so the forced RLS policy and the `clario_app_role` grant apply.
 */
export async function writeAuditLog(
  tx: Prisma.TransactionClient,
  input: WriteAuditLogInput,
): Promise<WriteAuditLogResult> {
  const previousState =
    input.previousState === undefined || input.previousState === null
      ? null
      : JSON.stringify(input.previousState);
  const resultingState =
    input.resultingState === undefined || input.resultingState === null
      ? null
      : JSON.stringify(input.resultingState);

  // Raw INSERT so the generated Prisma client does not force a value onto the
  // trigger-owned `row_integrity_hash` column. Only the caller-owned columns
  // are listed; the database fills sequence_num and both hash columns.
  const rows = await tx.$queryRaw<
    Array<{ id: string; sequence_num: bigint }>
  >`
    INSERT INTO audit_logs (
      actor_user_id,
      actor_role,
      actor_ip,
      institution_id,
      programme_id,
      academic_session_id,
      project_id,
      action_code,
      target_entity_type,
      target_entity_id,
      previous_state_jsonb,
      resulting_state_jsonb,
      justification_reason,
      outcome,
      is_confidential_academic_payload
    ) VALUES (
      ${input.actorUserId}::uuid,
      ${input.actorRole}::varchar,
      ${input.actorIp ?? null}::inet,
      ${input.institutionId}::uuid,
      ${input.programmeId ?? null}::uuid,
      ${input.academicSessionId ?? null}::uuid,
      ${input.projectId ?? null}::uuid,
      ${input.actionCode}::varchar,
      ${input.targetEntityType}::varchar,
      ${input.targetEntityId}::uuid,
      ${previousState}::jsonb,
      ${resultingState}::jsonb,
      ${input.justificationReason ?? null},
      ${input.outcome}::varchar,
      ${input.isConfidentialAcademicPayload ?? false}
    )
    RETURNING id, sequence_num
  `;

  const row = rows[0];
  if (row === undefined) {
    throw new Error("audit_logs INSERT returned no row");
  }

  return { id: row.id, sequenceNum: row.sequence_num };
}
