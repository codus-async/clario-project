import type { Logger } from "pino";

import type { PrismaClient } from "../../generated/prisma/client.js";
import { prisma } from "../database/prisma.js";
import type { EmailSender } from "./email-sender.js";
import type {
  EmailTemplateRenderer,
  OutboxEventRecord,
} from "./email-templates.js";
import {
  buildNotificationDispatchPlan,
  PrismaNotificationDispatchWriter,
  type NotificationDispatchPlan,
  type NotificationDispatchWriter,
} from "./notification-dispatch.js";

/**
 * Transactional-outbox relay (F-71 core, FR-247, AGENTS.md §3.6).
 *
 * Producers write `transactional_outbox_events` rows inside the business
 * transaction; this relay polls for unprocessed rows in the worker process
 * (`src/worker.ts`, architecture §2.1 "Outbox Relay Worker (Polls
 * outbox_events)") and dispatches them after commit, so an email-provider
 * outage can never block or roll back the triggering operation
 * (AC-F71-02, BR-NEW-04c). BullMQ remains the queue for the F-73 dispatch
 * catalogue and scheduled jobs; the relay itself is a database poller
 * because the outbox table is already the durable queue.
 *
 * Delivery semantics, given the current schema (a `processed` flag, no
 * attempt/status columns — no schema change in this step):
 *
 * - **Claim, dispatch and mark are one transaction.** The row is locked
 *   `FOR UPDATE SKIP LOCKED`, rendered and sent, then marked `processed`
 *   with its payload purged, all before commit. A second relay (or a
 *   restarted one) therefore never re-sends a committed dispatch, and
 *   concurrent relays skip rows another relay holds.
 * - **Failure leaves the row untouched.** If rendering or sending throws,
 *   the transaction rolls back: `processed` stays false and the payload
 *   stays intact for the next attempt. Retries back off exponentially
 *   in-process (attempt state is not persisted; a restart simply retries
 *   sooner). Dead-lettering after N attempts is F-73.
 * - **Payloads are purged on success.** Payloads can carry live credentials
 *   (the encrypted reset token); once dispatched, the row keeps only a
 *   tombstone so no readable credential outlives delivery
 *   (implementation defaults §7).
 * - The one unavoidable window — crash after the provider accepted the
 *   email but before commit — is covered by passing the outbox row id as
 *   the sender's idempotency key (FR-257).
 *
 * Slice 7 Step 0 (F-72/F-73 generation + dispatch enabler): inside the
 * same claim transaction the relay resolves the recipient from the
 * payload email, persists the in-app notification for classified
 * in-app-eligible types, and writes per-channel dispatch-ledger rows
 * (`notification-dispatch.ts`). Email send behaviour and idempotency
 * are unchanged; a failed send rolls the transaction back as before
 * and is then ledgered as a failed attempt in a separate write, so
 * the failure is recorded (FR-249) without altering retry semantics.
 * Notification failure can therefore never roll back the academic
 * transaction that produced the event — it committed before the relay
 * ran (FR-247/FR-254, NFR-DOM).
 */

export interface OutboxDispatchResult {
  /** Rows examined in this pass. */
  examined: number;
  dispatched: number;
  /** Rows another relay held, or that were already processed. */
  skipped: number;
  /** Rows whose dispatch failed and remain unprocessed for retry. */
  failed: number;
}

/**
 * Persistence port for the relay. The Prisma implementation below provides
 * the transactional claim; tests substitute an in-memory store with the
 * same contract.
 */
export interface OutboxEventStore {
  /** Ids of unprocessed events, oldest first. */
  listUnprocessedIds(limit: number): Promise<string[]>;
  /**
   * Runs `dispatch` against the locked, still-unprocessed event and marks
   * it processed (payload purged) in the same transaction. Resolves
   * `"skipped"` when the row is gone, already processed, or locked by
   * another relay. If `dispatch` throws, nothing is persisted and the
   * error propagates.
   */
  dispatchAtomically(
    eventId: string,
    dispatch: (
      event: OutboxEventRecord,
      writer: NotificationDispatchWriter,
    ) => Promise<void>,
  ): Promise<"dispatched" | "skipped">;
  /**
   * Ledger a failed email attempt after the claim transaction rolled
   * back. Best-effort operational recording (FR-249): the relay logs
   * and swallows failures here so retry behaviour never changes.
   */
  recordEmailFailure(
    plan: NotificationDispatchPlan,
    errorMessage: string,
    nextRetryAt: Date,
  ): Promise<void>;
}

interface OutboxRow {
  id: string;
  institution_id: string | null;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload_jsonb: unknown;
  created_at: Date;
}

/**
 * Prisma-backed store. `transactional_outbox_events` is not a forced-RLS
 * tenant table (platform-level events carry a NULL `institution_id`), and
 * `clario_worker_role` holds no table grants, so — like the auth account
 * repository — this runs on the plain client.
 */
export class PrismaOutboxEventStore implements OutboxEventStore {
  private readonly client: PrismaClient;

  constructor(client: PrismaClient = prisma) {
    this.client = client;
  }

  async listUnprocessedIds(limit: number): Promise<string[]> {
    const rows = await this.client.transactional_outbox_events.findMany({
      where: { processed: false },
      orderBy: { created_at: "asc" },
      take: limit,
      select: { id: true },
    });
    return rows.map((row) => row.id);
  }

  async dispatchAtomically(
    eventId: string,
    dispatch: (
      event: OutboxEventRecord,
      writer: NotificationDispatchWriter,
    ) => Promise<void>,
  ): Promise<"dispatched" | "skipped"> {
    return this.client.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<OutboxRow[]>`
        SELECT id, institution_id, event_type, aggregate_type, aggregate_id,
               payload_jsonb, created_at
        FROM transactional_outbox_events
        WHERE id = ${eventId}::uuid AND processed = false
        FOR UPDATE SKIP LOCKED
      `;
      const row = rows[0];
      if (row === undefined) {
        return "skipped";
      }

      await dispatch(
        {
          id: row.id,
          institutionId: row.institution_id,
          eventType: row.event_type,
          aggregateType: row.aggregate_type,
          aggregateId: row.aggregate_id,
          payload: row.payload_jsonb,
          createdAt: row.created_at,
        },
        new PrismaNotificationDispatchWriter(tx),
      );

      await tx.transactional_outbox_events.update({
        where: { id: row.id },
        data: {
          processed: true,
          processed_at: new Date(),
          // Purge: the payload may have carried a live credential.
          payload_jsonb: { purged: true, event_type: row.event_type },
        },
      });

      return "dispatched";
    });
  }

  async recordEmailFailure(
    plan: NotificationDispatchPlan,
    errorMessage: string,
    nextRetryAt: Date,
  ): Promise<void> {
    await new PrismaNotificationDispatchWriter(
      this.client,
    ).persistEmailFailure(plan, errorMessage, nextRetryAt);
  }
}

export interface OutboxRelayOptions {
  store: OutboxEventStore;
  renderer: EmailTemplateRenderer;
  emailSender: EmailSender;
  logger: Logger;
  /** Max events examined per pass. Default 50. */
  batchSize?: number;
  /** First retry delay after a failure; doubles per attempt. Default 30s. */
  retryBaseDelayMs?: number;
  /** Retry delay ceiling. Default 15 minutes. */
  retryMaxDelayMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
}

interface RetryState {
  attempts: number;
  nextAttemptAt: number;
}

export class OutboxRelay {
  private readonly store: OutboxEventStore;
  private readonly renderer: EmailTemplateRenderer;
  private readonly emailSender: EmailSender;
  private readonly logger: Logger;
  private readonly batchSize: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly now: () => number;
  private readonly retries = new Map<string, RetryState>();

  constructor(options: OutboxRelayOptions) {
    this.store = options.store;
    this.renderer = options.renderer;
    this.emailSender = options.emailSender;
    this.logger = options.logger;
    this.batchSize = options.batchSize ?? 50;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 30_000;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? 15 * 60_000;
    this.now = options.now ?? Date.now;
  }

  /**
   * One dispatch pass over the oldest unprocessed events. A failure on one
   * event never blocks the rest of the batch, and never propagates: the
   * business transaction that produced the event committed long ago.
   */
  async dispatchPending(): Promise<OutboxDispatchResult> {
    const result: OutboxDispatchResult = {
      examined: 0,
      dispatched: 0,
      skipped: 0,
      failed: 0,
    };

    const candidateIds = await this.store.listUnprocessedIds(this.batchSize);
    for (const eventId of candidateIds) {
      const retry = this.retries.get(eventId);
      if (retry !== undefined && retry.nextAttemptAt > this.now()) {
        continue;
      }
      result.examined += 1;

      // Captured once rendering + recipient resolution succeed, so a
      // send failure can be ledgered after the claim transaction
      // rolls back. Render/resolution failures have no plan and are
      // logged only, exactly as before Step 0.
      let failurePlan: NotificationDispatchPlan | null = null;
      try {
        const outcome = await this.store.dispatchAtomically(
          eventId,
          async (event, writer) => {
            const message = this.renderer.render(event);
            const recipient = await writer.resolveRecipient(
              message.to,
              event.institutionId,
            );
            const plan = buildNotificationDispatchPlan({
              event,
              rendered: message,
              recipient,
            });
            failurePlan = plan;
            const sendResult = await this.emailSender.send(message);
            await writer.persistDelivered(
              plan,
              sendResult.providerMessageId,
            );
          },
        );
        if (outcome === "dispatched") {
          result.dispatched += 1;
          this.retries.delete(eventId);
        } else {
          result.skipped += 1;
        }
      } catch (error) {
        result.failed += 1;
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(
          this.retryBaseDelayMs * 2 ** (attempts - 1),
          this.retryMaxDelayMs,
        );
        const nextAttemptAt = this.now() + delay;
        this.retries.set(eventId, { attempts, nextAttemptAt });
        if (failurePlan !== null) {
          try {
            await this.store.recordEmailFailure(
              failurePlan,
              error instanceof Error
                ? error.message.slice(0, 1_000)
                : "Unknown dispatch failure",
              new Date(nextAttemptAt),
            );
          } catch (ledgerError) {
            this.logger.error(
              { module: "outbox-relay", err: ledgerError, eventId },
              "Failed to ledger email dispatch failure; retry behaviour unchanged",
            );
          }
        }
        this.logger.error(
          {
            module: "outbox-relay",
            err: error,
            eventId,
            attempts,
            retryInMs: delay,
          },
          "Outbox dispatch failed; event left unprocessed for retry",
        );
      }
    }

    return result;
  }
}
