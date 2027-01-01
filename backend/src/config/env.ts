
import { Buffer } from "node:buffer";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { config as loadEnv } from "dotenv";
import { z } from "zod";

const backendConfigDir = path.dirname(
  fileURLToPath(import.meta.url)
);
const repoRoot = path.resolve(
  backendConfigDir,
  "../../.."
);

loadEnv({
  path: path.join(repoRoot, ".env"),
});

const postgresUrlSchema = z
  .string()
  .url()
  .refine(
    (value) =>
      ["postgres:", "postgresql:"].includes(
        new URL(value).protocol
      ),
    "Must be a valid PostgreSQL connection URL"
  );

const redisUrlSchema = z
  .string()
  .url()
  .refine(
    (value) =>
      ["redis:", "rediss:"].includes(
        new URL(value).protocol
      ),
    "Must be a valid Redis connection URL"
  );

const timezoneSchema = z.string().refine(
  (value) => {
    try {
      new Intl.DateTimeFormat("en-US", {
        timeZone: value
      });

      return true;
    } catch {
      return false;
    }
  },
  "Must be a valid IANA timezone"
);

const positiveMinutes = z.coerce.number().int().positive();

/**
 * The development-only key that ships in `.env.example`. It is a valid
 * 32-byte key so a fresh checkout boots, and it is rejected outright in
 * production — a deployment that still carries it is refused at startup
 * rather than silently encrypting live credentials with a public key.
 */
export const PAYLOAD_ENCRYPTION_KEY_PLACEHOLDER =
  "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=";

/**
 * Base64-encoded 32-byte key that encrypts the secrets carried by
 * transactional-outbox payloads (F-71). A single-use password-reset token
 * is a live credential, so it must never be readable in the database.
 */
const payloadEncryptionKeySchema = z
  .string()
  .min(1, "OUTBOX_PAYLOAD_ENCRYPTION_KEY is required.")
  .refine((value) => {
    const decoded = Buffer.from(value, "base64");
    return decoded.length === 32 && decoded.toString("base64") === value;
  }, "Must be a base64-encoded 32-byte key.");

/**
 * F-64 / F-65 configuration. Every authentication threshold and timeout stays
 * configuration-driven (implementation defaults §7, §11); the defaults below
 * are the values documented in clario_mvp_implementation_defaults.md §7 and
 * clario_mvp_system_design_and_architecture.md §4.1.
 */
export const EnvironmentSchema = z.object({
  NODE_ENV: z.enum([
    "development",
    "test",
    "production"
  ]),

  PORT: z.coerce.number().int().positive(),

  DATABASE_URL: postgresUrlSchema,

  DIRECT_URL: postgresUrlSchema,

  REDIS_URL: redisUrlSchema,

  LOG_LEVEL: z.enum([
    "fatal",
    "error",
    "warn",
    "info",
    "debug",
    "trace"
  ]),

  APP_TIMEZONE: timezoneSchema.default("Africa/Lagos"),

  /** Express `trust proxy` hop count used to derive the client IP (0 = disabled). */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),

  SESSION_ABSOLUTE_LIFETIME_MINUTES: positiveMinutes.default(720),

  SESSION_INACTIVITY_TIMEOUT_MINUTES_PLATFORM_ADMIN:
    positiveMinutes.default(30),
  SESSION_INACTIVITY_TIMEOUT_MINUTES_INSTITUTIONAL_ADMIN:
    positiveMinutes.default(30),
  SESSION_INACTIVITY_TIMEOUT_MINUTES_PROJECT_COORDINATOR:
    positiveMinutes.default(30),
  SESSION_INACTIVITY_TIMEOUT_MINUTES_PROJECT_SUPERVISOR:
    positiveMinutes.default(60),
  SESSION_INACTIVITY_TIMEOUT_MINUTES_PROJECT_EXAMINER:
    positiveMinutes.default(60),
  SESSION_INACTIVITY_TIMEOUT_MINUTES_STUDENT:
    positiveMinutes.default(60),

  /** Lifetime of the single-use self-service password-reset token. */
  PASSWORD_RESET_TOKEN_TTL_MINUTES: positiveMinutes.default(30),

  /**
   * Base64-encoded 32-byte key used to encrypt the secrets carried by the
   * transactional outbox (F-71). Required in every environment: the
   * password-reset token must never sit in the database in clear text.
   */
  OUTBOX_PAYLOAD_ENCRYPTION_KEY: payloadEncryptionKeySchema,

  /**
   * Transactional-email transport (F-71). Only the log-only development
   * transport is implemented today; `ses` is the documented production
   * provider (implementation defaults §5) and its adapter arrives behind
   * the same port — selecting it before then fails worker startup loudly.
   * `log` is rejected in production below so real mail can never silently
   * drop into a log file.
   */
  EMAIL_TRANSPORT: z.enum(["log", "ses"]).default("log"),

  /** Public base URL of the web client, used for email deep links (FR-248). */
  APP_BASE_URL: z.url().default("http://localhost:3000"),

  /** Outbox relay poll interval in the worker process (F-71). */
  OUTBOX_RELAY_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(5_000),

  /** Max outbox events examined per relay pass. */
  OUTBOX_RELAY_BATCH_SIZE: z.coerce.number().int().positive().default(50),

  LOGIN_MAX_FAILED_ATTEMPTS: z.coerce.number().int().positive().default(5),
  LOGIN_FAILURE_WINDOW_MINUTES: positiveMinutes.default(15),
  LOGIN_LOCKOUT_BASE_COOLDOWN_MINUTES: positiveMinutes.default(15),
  LOGIN_LOCKOUT_COOLDOWN_MULTIPLIER:
    z.coerce.number().min(1).default(2),
  LOGIN_LOCKOUT_MAX_COOLDOWN_MINUTES: positiveMinutes.default(60),

  /**
   * Upper bound on in-flight Argon2id verifications per client IP and per
   * login identifier. Reservations are taken *before* the KDF runs so a burst
   * of concurrent logins cannot exhaust backend memory (review finding P1).
   */
  LOGIN_MAX_CONCURRENT_VERIFICATIONS: z.coerce
    .number()
    .int()
    .positive()
    .default(5),

  /**
   * Process-wide cap on in-flight Argon2id verifications. Bounds total memory
   * even when a distributed attack uses many distinct IPs/identifiers.
   */
  LOGIN_MAX_CONCURRENT_VERIFICATIONS_GLOBAL: z.coerce
    .number()
    .int()
    .positive()
    .default(16),

  /**
   * Dispatch rate limit for the account-lifecycle endpoints (H-1, SEC-05):
   * how many activation / password-forgot / password-reset dispatches one
   * client IP (or one forgot-password identifier) may trigger per window, and
   * a process-wide ceiling bounding total outbound mail. Keys are disjoint
   * from the login-failure counters, so throttling dispatch can never lock an
   * account out of its own login.
   */
  LOGIN_DISPATCH_WINDOW_MINUTES: positiveMinutes.default(15),
  LOGIN_DISPATCH_MAX_PER_WINDOW: z.coerce.number().int().positive().default(5),
  LOGIN_DISPATCH_MAX_PER_WINDOW_GLOBAL: z.coerce
    .number()
    .int()
    .positive()
    .default(200),

  /**
   * First Platform Admin bootstrap (F-05 Step 1). Both values are optional
   * at process level — the API/worker boot without them — but the bootstrap
   * command refuses to run unless both are set, and setting only one is a
   * configuration error (checked below). The command is idempotent: it
   * no-ops once an ACTIVE or INVITED platform admin exists, so leaving
   * these set after first boot is harmless.
   */
  BOOTSTRAP_PLATFORM_ADMIN_NAME: z
    .string()
    .trim()
    .min(2)
    .max(100)
    .optional(),
  BOOTSTRAP_PLATFORM_ADMIN_EMAIL: z
    .string()
    .trim()
    .max(254)
    .pipe(z.email())
    .optional(),

  /**
   * Document storage (F-76–F-78, Slice 5 Step 0). `local` is the
   * dev/test filesystem driver; `s3` is any S3-compatible object store
   * (decision 3). Production must select `s3` with a bucket and
   * credentials — enforced below, like the log-only email transport —
   * so academic documents can never silently land on an API disk.
   * Provider/bucket/credentials are the user's production decision
   * (OD-15); development proceeds against the local driver regardless.
   */
  STORAGE_DRIVER: z.enum(["local", "s3"]).default("local"),
  /** Local driver root directory (keys are opaque UUID paths under it). */
  STORAGE_LOCAL_ROOT: z.string().trim().min(1).default("./storage-data"),
  /** Bucket name recorded on every storage object (local sentinel ok). */
  STORAGE_BUCKET: z.string().trim().min(1).max(100).default("clario-local"),
  /** S3-compatible endpoint (omit for AWS S3 regional endpoint). */
  STORAGE_S3_ENDPOINT: z.url().optional(),
  STORAGE_S3_REGION: z.string().trim().min(1).default("us-east-1"),
  STORAGE_S3_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  STORAGE_S3_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
  STORAGE_S3_SESSION_TOKEN: z.string().trim().min(1).optional(),
  /**
   * Recorded as `storage_objects.encryption_key_ref`: the provider/KMS
   * key reference for server-side encryption, or the documented local
   * sentinel. Never a key itself.
   */
  STORAGE_ENCRYPTION_KEY_REF: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .default("local-filesystem-dev-only"),

  /**
   * Malware scanning (FR-263). `clamd` talks INSTREAM to a ClamAV
   * daemon and fails closed when unreachable; `bypass` is an explicit
   * development-only mode (deterministic clean result) rejected in
   * production below — an upload must never be silently `CLEAN`.
   */
  MALWARE_SCAN_MODE: z.enum(["clamd", "bypass"]).default("bypass"),
  CLAMD_HOST: z.string().trim().min(1).default("127.0.0.1"),
  CLAMD_PORT: z.coerce.number().int().positive().max(65535).default(3310),
  CLAMD_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000)
}).superRefine((data, ctx) => {
  const bootstrapNameSet = data.BOOTSTRAP_PLATFORM_ADMIN_NAME !== undefined;
  const bootstrapEmailSet = data.BOOTSTRAP_PLATFORM_ADMIN_EMAIL !== undefined;
  if (bootstrapNameSet !== bootstrapEmailSet) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [
        bootstrapNameSet
          ? "BOOTSTRAP_PLATFORM_ADMIN_EMAIL"
          : "BOOTSTRAP_PLATFORM_ADMIN_NAME",
      ],
      message:
        "BOOTSTRAP_PLATFORM_ADMIN_NAME and BOOTSTRAP_PLATFORM_ADMIN_EMAIL must be set together (or both omitted)",
    });
  }
  // `cooldownSecondsFor` computes min(base × multiplier^n, max); a base above
  // the max would silently never apply, so reject the misconfiguration at
  // startup instead.
  if (
    data.LOGIN_LOCKOUT_MAX_COOLDOWN_MINUTES <
    data.LOGIN_LOCKOUT_BASE_COOLDOWN_MINUTES
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["LOGIN_LOCKOUT_MAX_COOLDOWN_MINUTES"],
      message:
        "must be >= LOGIN_LOCKOUT_BASE_COOLDOWN_MINUTES (the base cooldown would never apply otherwise)",
    });
  }

  if (data.NODE_ENV === "production" && data.EMAIL_TRANSPORT === "log") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["EMAIL_TRANSPORT"],
      message:
        "the log-only email transport must not run in production (transactional email would be silently dropped)",
    });
  }

  if (data.NODE_ENV === "production" && data.STORAGE_DRIVER !== "s3") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["STORAGE_DRIVER"],
      message:
        "production document storage must use the s3 driver (set STORAGE_DRIVER=s3 with bucket and credentials); the local filesystem driver is dev/test only",
    });
  }

  if (data.STORAGE_DRIVER === "s3") {
    if (data.STORAGE_S3_ACCESS_KEY_ID === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STORAGE_S3_ACCESS_KEY_ID"],
        message: "required when STORAGE_DRIVER=s3",
      });
    }
    if (data.STORAGE_S3_SECRET_ACCESS_KEY === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["STORAGE_S3_SECRET_ACCESS_KEY"],
        message: "required when STORAGE_DRIVER=s3",
      });
    }
  }

  if (data.NODE_ENV === "production" && data.MALWARE_SCAN_MODE !== "clamd") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["MALWARE_SCAN_MODE"],
      message:
        "production uploads must be malware-scanned (set MALWARE_SCAN_MODE=clamd); the bypass mode is development-only and would mark unscanned files CLEAN",
    });
  }

  if (
    data.NODE_ENV === "production" &&
    data.OUTBOX_PAYLOAD_ENCRYPTION_KEY ===
      PAYLOAD_ENCRYPTION_KEY_PLACEHOLDER
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["OUTBOX_PAYLOAD_ENCRYPTION_KEY"],
      message:
        "must not be the documented development placeholder in production (generate one with: node -e \"console.log(require('node:crypto').randomBytes(32).toString('base64'))\")",
    });
  }
});

export type Environment = z.infer<
  typeof EnvironmentSchema
>;

const result = EnvironmentSchema.safeParse(process.env);

if (!result.success) {
  const errors = result.error.issues
    .map(
      (issue) =>
        `${issue.path.join(".")}: ${issue.message}`
    )
    .join("\n");

  throw new Error(
    `Invalid environment configuration:\n${errors}`
  );
}

export const env: Readonly<Environment> = Object.freeze(
  result.data
);
