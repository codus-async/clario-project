import { afterEach, describe, expect, it, vi } from "vitest";

import {
  EnvironmentSchema,
  PAYLOAD_ENCRYPTION_KEY_PLACEHOLDER,
} from "../../config/env.js";

const validEnv = {
  NODE_ENV: "test",
  PORT: "3000",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/clario",
  DIRECT_URL: "postgresql://user:pass@localhost:5432/clario",
  REDIS_URL: "redis://localhost:6379",
  LOG_LEVEL: "info",
  OUTBOX_PAYLOAD_ENCRYPTION_KEY:
    "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=",
};

describe("EnvironmentSchema", () => {
  it("accepts a valid configuration", () => {
    const result = EnvironmentSchema.safeParse(validEnv);

    expect(result.success).toBe(true);
  });

  it("rejects an invalid NODE_ENV", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      NODE_ENV: "staging",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing PORT", () => {
    const { PORT: _PORT, ...rest } = validEnv;
    const result = EnvironmentSchema.safeParse(rest);

    expect(result.success).toBe(false);
  });

  it("rejects a non-numeric PORT", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      PORT: "not-a-number",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing DATABASE_URL", () => {
    const { DATABASE_URL: _DATABASE_URL, ...rest } = validEnv;
    const result = EnvironmentSchema.safeParse(rest);

    expect(result.success).toBe(false);
  });

  it("rejects a non-PostgreSQL DATABASE_URL", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      DATABASE_URL: "mysql://user:pass@localhost:3306/clario",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a missing DIRECT_URL", () => {
    const { DIRECT_URL: _DIRECT_URL, ...rest } = validEnv;
    const result = EnvironmentSchema.safeParse(rest);

    expect(result.success).toBe(false);
  });

  it("rejects a missing REDIS_URL", () => {
    const { REDIS_URL: _REDIS_URL, ...rest } = validEnv;
    const result = EnvironmentSchema.safeParse(rest);

    expect(result.success).toBe(false);
  });

  it("rejects a non-Redis REDIS_URL", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      REDIS_URL: "http://localhost:6379",
    });

    expect(result.success).toBe(false);
  });

  it("rejects an invalid LOG_LEVEL", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      LOG_LEVEL: "verbose",
    });

    expect(result.success).toBe(false);
  });

  it("defaults APP_TIMEZONE when omitted", () => {
    const result = EnvironmentSchema.safeParse(validEnv);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.APP_TIMEZONE).toBe("Africa/Lagos");
    }
  });

  it("rejects a lockout max cooldown below the base cooldown", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      LOGIN_LOCKOUT_BASE_COOLDOWN_MINUTES: "120",
      LOGIN_LOCKOUT_MAX_COOLDOWN_MINUTES: "60",
    });

    expect(result.success).toBe(false);
  });

  it("accepts a lockout max cooldown equal to the base cooldown", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      LOGIN_LOCKOUT_BASE_COOLDOWN_MINUTES: "60",
      LOGIN_LOCKOUT_MAX_COOLDOWN_MINUTES: "60",
    });

    expect(result.success).toBe(true);
  });

  it("rejects a missing outbox payload encryption key", () => {
    const {
      OUTBOX_PAYLOAD_ENCRYPTION_KEY: _OUTBOX_PAYLOAD_ENCRYPTION_KEY,
      ...rest
    } = validEnv;
    const result = EnvironmentSchema.safeParse(rest);

    expect(result.success).toBe(false);
  });

  it("rejects an outbox payload encryption key that is not 32 bytes", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      // 16 bytes — too short for AES-256.
      OUTBOX_PAYLOAD_ENCRYPTION_KEY:
        "c2hvcnQta2V5LTAwMDAwMDA=",
    });

    expect(result.success).toBe(false);
  });

  it("rejects the development placeholder in production", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      NODE_ENV: "production",
      OUTBOX_PAYLOAD_ENCRYPTION_KEY: PAYLOAD_ENCRYPTION_KEY_PLACEHOLDER,
    });

    expect(result.success).toBe(false);
  });

  it("accepts a real outbox payload encryption key in production", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      NODE_ENV: "production",
      EMAIL_TRANSPORT: "ses",
      OUTBOX_PAYLOAD_ENCRYPTION_KEY:
        "8J3vQ0hZ6dYl0m1kQ2wE5rT7yU9iO4pA6sD8fG0hJ2k=",
      // Slice 5 Step 0: production storage + scanning are mandatory.
      STORAGE_DRIVER: "s3",
      STORAGE_S3_ACCESS_KEY_ID: "key",
      STORAGE_S3_SECRET_ACCESS_KEY: "secret",
      MALWARE_SCAN_MODE: "clamd",
    });

    expect(result.success).toBe(true);
  });

  it("rejects the log-only email transport in production", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      NODE_ENV: "production",
      EMAIL_TRANSPORT: "log",
      OUTBOX_PAYLOAD_ENCRYPTION_KEY:
        "8J3vQ0hZ6dYl0m1kQ2wE5rT7yU9iO4pA6sD8fG0hJ2k=",
    });

    expect(result.success).toBe(false);
  });

  it("accepts bootstrap platform admin name and email together (F-05)", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      BOOTSTRAP_PLATFORM_ADMIN_NAME: "Ada Admin",
      BOOTSTRAP_PLATFORM_ADMIN_EMAIL: "ada@example.com",
    });

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.BOOTSTRAP_PLATFORM_ADMIN_EMAIL).toBe(
        "ada@example.com",
      );
    }
  });

  it("rejects a bootstrap name without an email (F-05)", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      BOOTSTRAP_PLATFORM_ADMIN_NAME: "Ada Admin",
    });

    expect(result.success).toBe(false);
  });

  it("rejects a bootstrap email without a name (F-05)", () => {
    const result = EnvironmentSchema.safeParse({
      ...validEnv,
      BOOTSTRAP_PLATFORM_ADMIN_EMAIL: "ada@example.com",
    });

    expect(result.success).toBe(false);
  });

  it("defaults the outbox relay and email configuration", () => {
    const result = EnvironmentSchema.safeParse(validEnv);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.EMAIL_TRANSPORT).toBe("log");
      expect(result.data.APP_BASE_URL).toBe("http://localhost:3000");
      expect(result.data.OUTBOX_RELAY_POLL_INTERVAL_MS).toBe(5_000);
      expect(result.data.OUTBOX_RELAY_BATCH_SIZE).toBe(50);
    }
  });
});

describe("env module load", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("throws Invalid environment configuration when NODE_ENV is invalid", async () => {
    vi.stubEnv("NODE_ENV", "staging");
    vi.resetModules();

    await expect(import("../../config/env.js")).rejects.toThrow(
      /Invalid environment configuration/,
    );
  });

  it("throws Invalid environment configuration when PORT is not a number", async () => {
    vi.stubEnv("PORT", "not-a-port");
    vi.resetModules();

    await expect(import("../../config/env.js")).rejects.toThrow(
      /Invalid environment configuration/,
    );
  });

  it("throws Invalid environment configuration when LOG_LEVEL is invalid", async () => {
    vi.stubEnv("LOG_LEVEL", "verbose");
    vi.resetModules();

    await expect(import("../../config/env.js")).rejects.toThrow(
      /Invalid environment configuration/,
    );
  });
});
