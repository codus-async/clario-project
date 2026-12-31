import { isIP } from "node:net";
import { randomUUID } from "node:crypto";

import type { Logger } from "pino";

import type {
  AuditRecord,
  AuditRecordInput,
} from "../../infrastructure/audit/audit-writer.js";
import type { PepSecurityEvent, PepSecurityEventSink } from "./pep.types.js";

/**
 * F-82 audit sink for PEP denials (FR-231, FR-279 item 6: unauthorized
 * access attempts are administrative security events).
 *
 * Each denial appends one `UNAUTHORIZED_ACCESS_ATTEMPT` audit record with
 * outcome `DENIED`, in the institution's hash chain when the session
 * resolved to a tenant, or in the platform-level chain when it did not
 * (e.g. a session-gate denial). The denied request never opened a tenant
 * transaction, so the record is written standalone.
 *
 * The audit row is also logged as a structured warning, preserving the
 * previous observability. A failed audit write is logged and swallowed:
 * recording the denial must never turn the denial itself into a 500 (the
 * middleware guards this too).
 */

/** Minimal writer port so tests can substitute a fake. */
export interface PepAuditWriterPort {
  append(input: AuditRecordInput): Promise<AuditRecord>;
}

export interface PepAuditSinkDependencies {
  auditWriter: PepAuditWriterPort;
  logger: Logger;
}

export function pepSecurityEventToAuditRecord(
  event: PepSecurityEvent,
): AuditRecordInput {
  return {
    institutionId: event.institutionId,
    actorUserId: event.userId,
    actorRole: event.activeRole ?? "UNAUTHENTICATED",
    actorIp:
      event.ip !== null && isIP(event.ip) !== 0 ? event.ip : null,
    actionCode: "UNAUTHORIZED_ACCESS_ATTEMPT",
    targetEntityType: "security_event",
    // A denial has no single target record (the attempted resource may not
    // exist); the row is its own entity, correlated by request id below.
    targetEntityId: randomUUID(),
    resultingState: {
      gate: event.gate,
      code: event.code,
      method: event.method,
      path: event.path,
      request_id: event.requestId,
    },
    justificationReason: event.detail,
    outcome: "DENIED",
  };
}

export function createPepSecurityEventSink(
  deps: PepAuditSinkDependencies,
): PepSecurityEventSink {
  return async (event) => {
    deps.logger.warn(
      {
        module: "access-control",
        ...event,
      },
      "PEP access denial",
    );

    try {
      await deps.auditWriter.append(pepSecurityEventToAuditRecord(event));
    } catch (error) {
      deps.logger.error(
        {
          module: "access-control",
          err: error,
          requestId: event.requestId,
          gate: event.gate,
          code: event.code,
        },
        "Failed to write F-82 audit record for PEP denial",
      );
    }
  };
}
