import { env } from "./config/env.js";
import {
  connectDatabase,
  disconnectDatabase,
} from "./infrastructure/database/prisma.js";
import { baseLogger } from "./infrastructure/logging/logger.js";
import { platformAdminService } from "./modules/platform/platform.dependencies.js";

/**
 * First Platform Admin bootstrap (F-05 Step 1).
 *
 * ```bash
 * BOOTSTRAP_PLATFORM_ADMIN_NAME="Ada Admin" \
 * BOOTSTRAP_PLATFORM_ADMIN_EMAIL=ada@example.com \
 *   pnpm --filter backend bootstrap:platform-admin
 * # built form: pnpm --filter backend build && \
 * #   pnpm --filter backend start:bootstrap:platform-admin
 * ```
 *
 * Creates the first platform admin as `INVITED` and queues the one-time
 * activation email through the transactional outbox — run the worker
 * (`pnpm --filter backend worker`) to dispatch it; in development the log
 * transport prints the activation link. Activation and MFA enrolment then
 * go through the normal F-64/F-65 flows.
 *
 * Idempotent: when an `ACTIVE` or `INVITED` platform admin already exists
 * this is a no-op (exit 0) and never resets or re-invites anyone. The
 * activation token is never printed here; it only travels in the email.
 */
async function main(): Promise<void> {
  const fullName = env.BOOTSTRAP_PLATFORM_ADMIN_NAME;
  const email = env.BOOTSTRAP_PLATFORM_ADMIN_EMAIL;
  if (fullName === undefined || email === undefined) {
    baseLogger.error(
      { module: "bootstrap" },
      "BOOTSTRAP_PLATFORM_ADMIN_NAME and BOOTSTRAP_PLATFORM_ADMIN_EMAIL must both be set to bootstrap the first platform admin.",
    );
    process.exitCode = 1;
    return;
  }

  await connectDatabase();
  try {
    const result = await platformAdminService.bootstrapPlatformAdmin({
      fullName,
      email,
    });
    if (result.status === "created") {
      baseLogger.info(
        {
          module: "bootstrap",
          adminId: result.admin?.id,
          email: result.admin?.email,
        },
        "First platform admin created (INVITED). Run the worker to dispatch the activation email, then activate and enrol MFA.",
      );
    } else {
      baseLogger.info(
        { module: "bootstrap" },
        "A platform admin already exists (ACTIVE or INVITED); bootstrap is a no-op.",
      );
    }
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  baseLogger.fatal(
    { err: error, module: "bootstrap" },
    "Platform admin bootstrap failed",
  );
  process.exitCode = 1;
});
