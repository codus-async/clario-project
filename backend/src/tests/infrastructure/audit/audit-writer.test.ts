import { describe, expect, it } from "vitest";

import type { Prisma, PrismaClient } from "../../../generated/prisma/client.js";
import {
  AuditRecordValidationError,
  AuditWriter,
  appendAuditRecord,
  type AuditRecordInput,
} from "../../../infrastructure/audit/audit-writer.js";

const INSTITUTION_ID = "11111111-1111-4111-8111-111111111111";
const ACTOR_ID = "22222222-2222-4222-8222-222222222222";
const TARGET_ID = "33333333-3333-4333-8333-333333333333";

const validInput: AuditRecordInput = {
  institutionId: INSTITUTION_ID,
  actorUserId: ACTOR_ID,
  actorRole: "INSTITUTIONAL_ADMIN",
  actorIp: "203.0.113.10",
  actionCode: "USER_ROLE_CHANGED",
  targetEntityType: "user",
  targetEntityId: TARGET_ID,
  previousState: { roles: ["STUDENT"] },
  resultingState: { roles: ["STUDENT", "PROJECT_SUPERVISOR"] },
  justificationReason: "Departmental appointment",
  outcome: "SUCCESS",
};

interface CapturedCreate {
  data: Record<string, unknown>;
}

/**
 * Fake transaction client capturing the insert. The hash chain itself is
 * computed by the database trigger, so the fake returns trigger-shaped
 * values; chain linkage is asserted against PostgreSQL in the integration
 * suite.
 */
function fakeTx(captured: CapturedCreate[]): Prisma.TransactionClient {
  return {
    audit_logs: {
      create: async (args: CapturedCreate) => {
        captured.push(args);
        return {
          id: "44444444-4444-4444-8444-444444444444",
          sequence_num: 7n,
          institution_id: INSTITUTION_ID,
          previous_row_hash: "a".repeat(64),
          row_integrity_hash: "b".repeat(64),
          created_at: new Date("2026-12-31T14:00:00.000Z"),
        };
      },
    },
  } as unknown as Prisma.TransactionClient;
}

describe("appendAuditRecord (F-82)", () => {
  it("maps the record onto audit_logs and returns the trigger-computed chain links", async () => {
    const captured: CapturedCreate[] = [];
    const record = await appendAuditRecord(fakeTx(captured), validInput);

    expect(captured).toHaveLength(1);
    expect(captured[0]?.data).toMatchObject({
      institution_id: INSTITUTION_ID,
      actor_user_id: ACTOR_ID,
      actor_role: "INSTITUTIONAL_ADMIN",
      actor_ip: "203.0.113.10",
      action_code: "USER_ROLE_CHANGED",
      is_confidential_academic_payload: false,
      target_entity_type: "user",
      target_entity_id: TARGET_ID,
      previous_state_jsonb: { roles: ["STUDENT"] },
      resulting_state_jsonb: { roles: ["STUDENT", "PROJECT_SUPERVISOR"] },
      justification_reason: "Departmental appointment",
      outcome: "SUCCESS",
      // Placeholders: the BEFORE INSERT trigger overwrites both hashes.
      previous_row_hash: null,
      row_integrity_hash: "0".repeat(64),
    });
    expect(record).toEqual({
      id: "44444444-4444-4444-8444-444444444444",
      sequenceNum: 7n,
      institutionId: INSTITUTION_ID,
      previousRowHash: "a".repeat(64),
      rowIntegrityHash: "b".repeat(64),
      createdAt: new Date("2026-12-31T14:00:00.000Z"),
    });
  });

  it("defaults platform-level records to a NULL institution and omitted snapshots", async () => {
    const captured: CapturedCreate[] = [];
    await appendAuditRecord(fakeTx(captured), {
      actorRole: "PLATFORM_ADMIN",
      actionCode: "PLATFORM_ADMIN_INVITED",
      targetEntityType: "user",
      targetEntityId: TARGET_ID,
      outcome: "SUCCESS",
    });

    expect(captured[0]?.data.institution_id).toBeNull();
    expect(captured[0]?.data.actor_user_id).toBeNull();
    expect(captured[0]?.data).not.toHaveProperty("previous_state_jsonb");
    expect(captured[0]?.data).not.toHaveProperty("resulting_state_jsonb");
  });

  it("rejects records the schema would reject, before touching the database", async () => {
    const captured: CapturedCreate[] = [];
    const tx = fakeTx(captured);

    await expect(
      appendAuditRecord(tx, { ...validInput, targetEntityId: "not-a-uuid" }),
    ).rejects.toBeInstanceOf(AuditRecordValidationError);
    await expect(
      appendAuditRecord(tx, {
        ...validInput,
        outcome: "MAYBE" as AuditRecordInput["outcome"],
      }),
    ).rejects.toBeInstanceOf(AuditRecordValidationError);
    await expect(
      appendAuditRecord(tx, { ...validInput, actorIp: "not-an-ip" }),
    ).rejects.toBeInstanceOf(AuditRecordValidationError);
    await expect(
      appendAuditRecord(tx, { ...validInput, actionCode: "x".repeat(101) }),
    ).rejects.toBeInstanceOf(AuditRecordValidationError);

    expect(captured).toHaveLength(0);
  });
});

describe("AuditWriter", () => {
  it("append runs in its own transaction; appendInTransaction uses the caller's", async () => {
    const captured: CapturedCreate[] = [];
    let transactions = 0;
    const client = {
      $transaction: async (
        handler: (tx: Prisma.TransactionClient) => Promise<unknown>,
      ) => {
        transactions += 1;
        return handler(fakeTx(captured));
      },
    } as unknown as PrismaClient;

    const writer = new AuditWriter(client);
    await writer.append(validInput);
    expect(transactions).toBe(1);

    await writer.appendInTransaction(fakeTx(captured), validInput);
    expect(transactions).toBe(1);
    expect(captured).toHaveLength(2);
  });
});
