import { env } from "./config/env.js";
import {
  connectDatabase,
  disconnectDatabase,
} from "./infrastructure/database/prisma.js";
import { baseLogger } from "./infrastructure/logging/logger.js";
import { createOutboxRelay } from "./infrastructure/outbox/outbox.dependencies.js";
import { subscriptionService } from "./modules/billing/billing.dependencies.js";
import { deadlineSchedulerService } from "./modules/workspace/workspace.dependencies.js";

/**
 * Background worker process (architecture §2.1: asynchronous worker tier,
 * separate from the API server).
 *
 * Today it runs the F-71 transactional-outbox relay (poll
 * `transactional_outbox_events`, dispatch email, mark processed), the
 * F-04 subscription expiry sweep (FR-016 grace/expiry transitions; lazy
 * reconciliation on reads means the sweep is a backstop, not the only
 * path), and the F-79/F-80 deadline reminder/overdue sweep
 * (FR-272–FR-275; `scheduled_deadline_jobs` is the durable schedule,
 * catch-up after downtime is idempotent). Run it
 * alongside the API server:
 *
 * ```bash
 * pnpm --filter backend worker        # tsx, development
 * pnpm --filter backend build && pnpm --filter backend start:worker
 * ```
 *
 * Multiple worker replicas are safe: rows are claimed with
 * `FOR UPDATE SKIP LOCKED` inside the dispatch transaction.
 */

const relay = createOutboxRelay();
/** Expiry sweep cadence: at most once a minute regardless of relay poll. */
const SUBSCRIPTION_SWEEP_INTERVAL_MS = 60_000;
let lastSubscriptionSweepAt = 0;
/** Deadline sweep cadence: at most once a minute regardless of relay poll. */
const DEADLINE_SWEEP_INTERVAL_MS = 60_000;
let lastDeadlineSweepAt = 0;
let isShuttingDown = false;
let pollTimer: NodeJS.Timeout | undefined;
let inFlight: Promise<void> | undefined;

async function poll(): Promise<void> {
  if (Date.now() - lastSubscriptionSweepAt >= SUBSCRIPTION_SWEEP_INTERVAL_MS) {
    lastSubscriptionSweepAt = Date.now();
    try {
      const transitions =
        await subscriptionService.sweepExpiredSubscriptions();
      if (transitions > 0) {
        baseLogger.info(
          { module: "subscription-sweep", transitions },
          "Subscription expiry sweep transitioned subscriptions",
        );
      }
    } catch (error) {
      baseLogger.error(
        { module: "subscription-sweep", err: error },
        "Subscription expiry sweep failed; will retry",
      );
    }
  }
  if (Date.now() - lastDeadlineSweepAt >= DEADLINE_SWEEP_INTERVAL_MS) {
    lastDeadlineSweepAt = Date.now();
    try {
      const result = await deadlineSchedulerService.sweepDueDeadlineJobs();
      if (
        result.remindersDispatched > 0 ||
        result.overdueDetected > 0 ||
        result.failed > 0
      ) {
        baseLogger.info(
          { module: "deadline-sweep", ...result },
          "Deadline reminder/overdue sweep complete",
        );
      }
    } catch (error) {
      baseLogger.error(
        { module: "deadline-sweep", err: error },
        "Deadline sweep failed; will retry",
      );
    }
  }
  try {
    const result = await relay.dispatchPending();
    if (result.dispatched > 0 || result.failed > 0) {
      baseLogger.info(
        { module: "outbox-relay", ...result },
        "Outbox relay pass complete",
      );
    }
  } catch (error) {
    // A failed pass (e.g. database briefly unreachable) must not kill the
    // worker; the next poll retries. Events stay unprocessed meanwhile.
    baseLogger.error(
      { module: "outbox-relay", err: error },
      "Outbox relay pass failed; will retry on next poll",
    );
  }
}

function schedule(): void {
  if (isShuttingDown) {
    return;
  }
  pollTimer = setTimeout(() => {
    inFlight = poll().finally(schedule);
  }, env.OUTBOX_RELAY_POLL_INTERVAL_MS);
  pollTimer.unref();
}

async function startWorker(): Promise<void> {
  try {
    await connectDatabase();
    baseLogger.info(
      {
        pollIntervalMs: env.OUTBOX_RELAY_POLL_INTERVAL_MS,
        batchSize: env.OUTBOX_RELAY_BATCH_SIZE,
        emailTransport: env.EMAIL_TRANSPORT,
      },
      "Clario worker started (outbox relay, subscription + deadline sweeps)",
    );
    inFlight = poll().finally(schedule);
  } catch (error) {
    baseLogger.fatal({ err: error }, "Failed to start Clario worker");
    await disconnectDatabase().catch(() => undefined);
    process.exitCode = 1;
  }
}

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) {
    return;
  }
  isShuttingDown = true;
  baseLogger.info({ signal }, "Shutting down Clario worker");

  if (pollTimer !== undefined) {
    clearTimeout(pollTimer);
  }
  // Let an in-flight dispatch finish so its transaction commits cleanly;
  // anything not yet claimed stays unprocessed for the next worker.
  await inFlight?.catch(() => undefined);
  await disconnectDatabase();
  baseLogger.info("Clario worker shut down successfully");
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});

process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});

void startWorker();
