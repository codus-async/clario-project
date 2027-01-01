import type {
  AuditActionCode,
  AuditStateSnapshot,
  appendAuditRecord,
} from "../../infrastructure/audit/audit-writer.js";
import type { Prisma } from "../../generated/prisma/client.js";
import type { CoordinatorActor, CoordinatorScope } from "./coordinator.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Slice 4 module audit helper (FR-280/FR-281, Step 0 enabler).
 *
 * Every Slice 4 mutation appends its audit record inside the business
 * transaction through this helper, so the academic scope columns
 * (programme, session, project) and the confidential-payload flag are
 * always populated the same way. Payloads carry IDs, statuses and counts
 * only — topic titles, abstracts, feedback and other confidential academic
 * content never enter an audit snapshot (BR-25); when a snapshot does
 * reference a confidential record, `isConfidentialAcademicPayload` marks
 * it for redaction in scoped audit views (FR-283).
 */
export interface ScopedAuditInput {
  institutionId: string;
  programmeId: string;
  academicSessionId: string;
  projectId?: string | null;
  actor: CoordinatorActor;
  actionCode: AuditActionCode;
  targetEntityType: string;
  targetEntityId: string;
  previousState?: Record<string, AuditStateSnapshot>;
  resultingState?: Record<string, AuditStateSnapshot>;
  justificationReason?: string | null;
  isConfidentialAcademicPayload?: boolean;
  /** Defaults to SUCCESS; denied-attempt audits (FR-268) pass DENIED. */
  outcome?: "SUCCESS" | "DENIED" | "FAILED";
}

export async function appendScopedAudit(
  append: typeof appendAuditRecord,
  tx: Tx,
  input: ScopedAuditInput,
): Promise<void> {
  await append(tx, {
    institutionId: input.institutionId,
    programmeId: input.programmeId,
    academicSessionId: input.academicSessionId,
    projectId: input.projectId ?? null,
    actorUserId: input.actor.userId,
    actorRole: input.actor.activeRole,
    actorIp: input.actor.ip,
    actionCode: input.actionCode,
    isConfidentialAcademicPayload:
      input.isConfidentialAcademicPayload ?? false,
    targetEntityType: input.targetEntityType,
    targetEntityId: input.targetEntityId,
    ...(input.previousState !== undefined
      ? { previousState: input.previousState }
      : {}),
    ...(input.resultingState !== undefined
      ? { resultingState: input.resultingState }
      : {}),
    justificationReason: input.justificationReason ?? null,
    outcome: input.outcome ?? "SUCCESS",
  });
}

/** Coordinator-scoped convenience: scope columns come from the loaded scope. */
export async function appendCoordinatorAudit(
  append: typeof appendAuditRecord,
  tx: Tx,
  input: Omit<
    ScopedAuditInput,
    "institutionId" | "programmeId" | "academicSessionId"
  > & { scope: CoordinatorScope },
): Promise<void> {
  const { scope, ...rest } = input;
  await appendScopedAudit(append, tx, {
    ...rest,
    institutionId: scope.institutionId,
    programmeId: scope.programmeId,
    academicSessionId: scope.academicSessionId,
  });
}
