import pino from "pino";
import { describe, expect, it } from "vitest";

import type {
  AuditRecord,
  AuditRecordInput,
} from "../../../infrastructure/audit/audit-writer.js";
import {
  createPepSecurityEventSink,
  pepSecurityEventToAuditRecord,
} from "../../../modules/access-control/pep.audit-sink.js";
import type { PepSecurityEvent } from "../../../modules/access-control/pep.types.js";

const silentLogger = pino({ level: "silent" });

const denial: PepSecurityEvent = {
  gate: "tenant_scope",
  code: "CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED",
  requestId: "req-123",
  method: "GET",
  path: "/api/v1/projects/abc/documents",
  userId: "22222222-2222-4222-8222-222222222222",
  institutionId: "11111111-1111-4111-8111-111111111111",
  activeRole: "INSTITUTIONAL_ADMIN",
  ip: "203.0.113.10",
  detail: "Institutional Admins are blocked from confidential records.",
};

describe("pepSecurityEventToAuditRecord (F-82, FR-231)", () => {
  it("maps a denial onto a DENIED audit record in the tenant chain", () => {
    const record = pepSecurityEventToAuditRecord(denial);

    expect(record).toMatchObject({
      institutionId: denial.institutionId,
      actorUserId: denial.userId,
      actorRole: "INSTITUTIONAL_ADMIN",
      actorIp: "203.0.113.10",
      actionCode: "UNAUTHORIZED_ACCESS_ATTEMPT",
      targetEntityType: "security_event",
      justificationReason: denial.detail,
      outcome: "DENIED",
      resultingState: {
        gate: "tenant_scope",
        code: "CONFIDENTIAL_ACADEMIC_RECORD_BLOCKED",
        method: "GET",
        path: denial.path,
        request_id: "req-123",
      },
    });
    expect(record.targetEntityId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("maps an unauthenticated denial onto the platform chain", () => {
    const record = pepSecurityEventToAuditRecord({
      ...denial,
      gate: "session",
      code: "UNAUTHORIZED_SESSION",
      userId: null,
      institutionId: null,
      activeRole: null,
      ip: "not-an-ip",
    });

    expect(record.institutionId).toBeNull();
    expect(record.actorUserId).toBeNull();
    expect(record.actorRole).toBe("UNAUTHENTICATED");
    expect(record.actorIp).toBeNull();
  });
});

describe("createPepSecurityEventSink (F-82)", () => {
  it("appends the audit record for every denial", async () => {
    const appended: AuditRecordInput[] = [];
    const sink = createPepSecurityEventSink({
      auditWriter: {
        append: async (input) => {
          appended.push(input);
          return {} as AuditRecord;
        },
      },
      logger: silentLogger,
    });

    await sink(denial);

    expect(appended).toHaveLength(1);
    expect(appended[0]?.actionCode).toBe("UNAUTHORIZED_ACCESS_ATTEMPT");
  });

  it("swallows audit-write failures so the denial still renders", async () => {
    const sink = createPepSecurityEventSink({
      auditWriter: {
        append: async () => {
          throw new Error("database unreachable");
        },
      },
      logger: silentLogger,
    });

    await expect(sink(denial)).resolves.toBeUndefined();
  });
});
