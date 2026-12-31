import { RoleCode } from "@clario/shared-contracts";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../../errors/app-error.js";
import { ERROR_CODES } from "../../../errors/error-codes.js";
import { hashSingleUseToken } from "../../../modules/auth/auth.token.js";
import {
  INVITATION_TOKEN,
  PASSWORD,
  PASSWORD_RESET_TOKEN,
  createFakeAuthFixture,
  seedAccount,
  seedInstitution,
  seedRoles,
  seedSessionState,
  seedTenantUser,
  type FakeAccountRecord,
  type FakeAuthFixture,
} from "./auth.fakes.js";

const NEW_PASSWORD = "Correct-Horse-Battery-Staple-99!";

async function expectAppError(
  action: () => Promise<unknown>,
  code: string,
): Promise<AppError> {
  let caught: unknown;
  let rejected = false;
  try {
    await action();
  } catch (error) {
    caught = error;
    rejected = true;
  }
  expect(rejected, `expected ${code} to be thrown`).toBe(true);
  expect(caught).toBeInstanceOf(AppError);
  expect((caught as AppError).code).toBe(code);
  return caught as AppError;
}

function fixtureWithAccount(
  overrides: Partial<FakeAccountRecord> = {},
): FakeAuthFixture {
  const fixture = createFakeAuthFixture();
  seedInstitution(fixture);
  seedAccount(fixture, overrides);
  return fixture;
}

describe("AccountService.activate", () => {
  it("activates an invited account and stores the password hash", async () => {
    const fixture = fixtureWithAccount();

    const result = await fixture.accountService.activate({
      token: INVITATION_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    expect(result.accountStatus).toBe("ACTIVE");
    expect(result.mfaRequired).toBe(false);
    expect(result.mfaEnrolled).toBe(false);

    const account = fixture.accounts.accounts[0];
    expect(account?.accountStatus).toBe("ACTIVE");
    expect(account?.passwordHash).toBe(`fake-argon2id$${NEW_PASSWORD}`);
    // The invitation token is spent: it can never be replayed.
    expect(account?.invitationTokenHash).toBeNull();
    expect(account?.invitationExpiresAt).toBeNull();
  });

  it("activates an invited account only once", async () => {
    const fixture = fixtureWithAccount();

    await fixture.accountService.activate({
      token: INVITATION_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    const error = await expectAppError(
      () =>
        fixture.accountService.activate({
          token: INVITATION_TOKEN,
          password: "Another-Strong-Passphrase-42!",
          ip: "127.0.0.1"
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );
    expect(error.fieldErrors?.[0]?.field).toBe("token");

    // The replay did not change the stored password.
    const account = fixture.accounts.accounts[0];
    expect(account?.passwordHash).toBe(`fake-argon2id$${NEW_PASSWORD}`);
  });

  it("rejects an unknown invitation token", async () => {
    const fixture = fixtureWithAccount();

    const error = await expectAppError(
      () =>
        fixture.accountService.activate({
          token: "not-a-real-token",
          password: NEW_PASSWORD,
          ip: "127.0.0.1"
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );
    expect(error.fieldErrors?.[0]?.field).toBe("token");
    expect(fixture.accounts.accounts[0]?.accountStatus).toBe("INVITED");
  });

  it("rejects an expired invitation", async () => {
    const fixture = fixtureWithAccount({
      invitationExpiresAt: new Date(Date.now() - 60_000),
    });

    await expectAppError(
      () =>
        fixture.accountService.activate({
          token: INVITATION_TOKEN,
          password: NEW_PASSWORD,
          ip: "127.0.0.1"
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );
    expect(fixture.accounts.accounts[0]?.accountStatus).toBe("INVITED");
  });

  it("rejects a password shorter than the SEC-02 minimum", async () => {
    const fixture = fixtureWithAccount();

    const error = await expectAppError(
      () =>
        fixture.accountService.activate({
          token: INVITATION_TOKEN,
          password: "Short1!",
          ip: "127.0.0.1"
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );
    expect(error.fieldErrors?.[0]?.field).toBe("password");
    expect(fixture.accounts.accounts[0]?.accountStatus).toBe("INVITED");
  });

  it("rejects a password on the compromised-password list", async () => {
    const fixture = fixtureWithAccount();
    fixture.compromisedPasswords.compromised.add("Password1234!");

    const error = await expectAppError(
      () =>
        fixture.accountService.activate({
          token: INVITATION_TOKEN,
          password: "Password1234!",
          ip: "127.0.0.1"
        }),
      ERROR_CODES.COMPROMISED_OR_WEAK_PASSWORD,
    );
    expect(error.fieldErrors?.[0]?.field).toBe("password");
    expect(fixture.accounts.accounts[0]?.accountStatus).toBe("INVITED");
  });

  it("flags mandatory MFA for an institutional admin account", async () => {
    const fixture = fixtureWithAccount();
    seedRoles(fixture, [RoleCode.INSTITUTIONAL_ADMIN]);

    const result = await fixture.accountService.activate({
      token: INVITATION_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    expect(result.mfaRequired).toBe(true);
    expect(fixture.accounts.accounts[0]?.mfaRequired).toBe(true);
  });

  it("flags mandatory MFA for a project coordinator account", async () => {
    const fixture = fixtureWithAccount();
    seedRoles(fixture, [RoleCode.PROJECT_COORDINATOR]);

    const result = await fixture.accountService.activate({
      token: INVITATION_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    expect(result.mfaRequired).toBe(true);
  });

  it("does not flag MFA for a student account", async () => {
    const fixture = fixtureWithAccount();
    seedRoles(fixture, [RoleCode.STUDENT]);

    const result = await fixture.accountService.activate({
      token: INVITATION_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    expect(result.mfaRequired).toBe(false);
  });

  it("flags mandatory MFA for a platform admin account", async () => {
    const fixture = fixtureWithAccount({
      isPlatformAdmin: true,
      institutionId: null,
      email: "root@clario.ng",
    });

    const result = await fixture.accountService.activate({
      token: INVITATION_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    expect(result.mfaRequired).toBe(true);
  });

  it("rejects an invitation token that expires while the password is hashed", async () => {
    const start = new Date("2026-03-04T09:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(start);

    try {
      const fixture = fixtureWithAccount({
        invitationExpiresAt: new Date(start.getTime() + 1_000),
      });

      // Argon2id takes long enough for the token to expire while it runs; the
      // fake hasher reproduces that by moving the clock past the expiry.
      fixture.hasher.hash = async (plain: string) => {
        vi.setSystemTime(new Date(start.getTime() + 5_000));
        return `fake-argon2id$${plain}`;
      };

      const error = await expectAppError(
        () =>
          fixture.accountService.activate({
            token: INVITATION_TOKEN,
            password: NEW_PASSWORD,
            ip: "127.0.0.1"
          }),
        ERROR_CODES.VALIDATION_ERROR,
      );
      expect(error.fieldErrors?.[0]?.field).toBe("token");

      // The conditional write was compared against the time it actually ran,
      // not the time the lookup happened: nothing was activated.
      expect(fixture.accounts.accounts[0]?.accountStatus).toBe("INVITED");
      expect(fixture.accounts.accounts[0]?.passwordHash).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AccountService.requestPasswordReset", () => {
  it("issues a single-use token for an active account", async () => {
    const fixture = fixtureWithAccount({
      accountStatus: "ACTIVE",
      passwordHash: `fake-argon2id$${PASSWORD}`,
    });

    await fixture.accountService.requestPasswordReset({
      identifier: "tunde.adewale@unilag.edu.ng",
      institutionCode: "UNILAG",
      ip: "127.0.0.1"
    });

    expect(fixture.accounts.issuedResets).toHaveLength(1);
    const issued = fixture.accounts.issuedResets[0];
    expect(issued?.userId).toBe(fixture.accounts.accounts[0]?.id);
    expect(issued?.rawToken).not.toBe("");
    expect(issued?.tokenHash).not.toBe(issued?.rawToken);
    expect(issued?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it("does not reveal that an unknown identifier has no account", async () => {
    const fixture = fixtureWithAccount({ accountStatus: "ACTIVE" });

    await expect(
      fixture.accountService.requestPasswordReset({
        identifier: "nobody@unilag.edu.ng",
        ip: "127.0.0.1"
      }),
    ).resolves.toBeUndefined();

    expect(fixture.accounts.issuedResets).toHaveLength(0);
  });

  it("does not issue a token for a deactivated account", async () => {
    const fixture = fixtureWithAccount({ accountStatus: "DEACTIVATED" });

    await fixture.accountService.requestPasswordReset({
      identifier: "tunde.adewale@unilag.edu.ng",
      ip: "127.0.0.1"
    });

    expect(fixture.accounts.issuedResets).toHaveLength(0);
  });

  it("does not issue a token for an unknown institution code", async () => {
    const fixture = fixtureWithAccount({ accountStatus: "ACTIVE" });

    await fixture.accountService.requestPasswordReset({
      identifier: "tunde.adewale@unilag.edu.ng",
      institutionCode: "UNKNOWN",
      ip: "127.0.0.1"
    });

    expect(fixture.accounts.issuedResets).toHaveLength(0);
  });
});

describe("AccountService.resetPassword", () => {
  function seededActiveAccount(): FakeAuthFixture {
    const fixture = fixtureWithAccount({
      accountStatus: "ACTIVE",
      passwordHash: `fake-argon2id$${PASSWORD}`,
      passwordResetTokenHash: hashSingleUseToken(PASSWORD_RESET_TOKEN),
      passwordResetExpiresAt: new Date(Date.now() + 30 * 60_000),
    });
    // The login path reads the same `users` row, so the account is seeded
    // there as well: the session fence is checked against it.
    seedTenantUser(fixture);
    return fixture;
  }

  it("stores the new password and revokes every session of the account", async () => {
    const fixture = seededActiveAccount();
    const userId = fixture.accounts.accounts[0]?.id as string;

    // Two live sessions of the account.
    await fixture.sessions.create(
      {
        id: "session-one",
        userId,
        institutionId: fixture.accounts.accounts[0]?.institutionId ?? null,
        activeRole: RoleCode.STUDENT,
        activeCoordinatorAppointmentId: null,
        mfaVerified: false,
        ipAddress: null,
        userAgent: null,
        inactivityTimeoutMinutes: 60,
        createdAt: new Date(),
        lastActivityAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
      { passwordHash: `fake-argon2id$${PASSWORD}` },
    );
    await fixture.sessions.create(
      {
        id: "session-two",
        userId,
        institutionId: fixture.accounts.accounts[0]?.institutionId ?? null,
        activeRole: RoleCode.STUDENT,
        activeCoordinatorAppointmentId: null,
        mfaVerified: false,
        ipAddress: null,
        userAgent: null,
        inactivityTimeoutMinutes: 60,
        createdAt: new Date(),
        lastActivityAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
      { passwordHash: `fake-argon2id$${PASSWORD}` },
    );
    seedSessionState(fixture, "session-one");

    await fixture.accountService.resetPassword({
      token: PASSWORD_RESET_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    expect(fixture.accounts.accounts[0]?.passwordHash).toBe(
      `fake-argon2id$${NEW_PASSWORD}`,
    );
    // The reset token is consumed.
    expect(fixture.accounts.accounts[0]?.passwordResetTokenHash).toBeNull();

    // Every session of the account is revoked, in PostgreSQL and Redis.
    expect(fixture.sessions.rows.get("session-one")?.isRevoked).toBe(true);
    expect(fixture.sessions.rows.get("session-two")?.isRevoked).toBe(true);
    expect(fixture.sessions.rows.get("session-one")?.revokedReason).toBe(
      "PASSWORD_RESET",
    );
    expect(fixture.sessionStore.states.has("session-one")).toBe(false);
  });

  it("applies the new password and the session revocation as one operation", async () => {
    const fixture = seededActiveAccount();
    const userId = fixture.accounts.accounts[0]?.id as string;

    await fixture.sessions.create(
      {
        id: "session-three",
        userId,
        institutionId: fixture.accounts.accounts[0]?.institutionId ?? null,
        activeRole: RoleCode.STUDENT,
        activeCoordinatorAppointmentId: null,
        mfaVerified: false,
        ipAddress: null,
        userAgent: null,
        inactivityTimeoutMinutes: 60,
        createdAt: new Date(),
        lastActivityAt: new Date(),
        expiresAt: new Date(Date.now() + 60 * 60_000),
      },
      { passwordHash: `fake-argon2id$${PASSWORD}` },
    );

    await fixture.accountService.resetPassword({
      token: PASSWORD_RESET_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    // The stored hash changed *and* the session was revoked: there is no
    // state in which the new password is stored while a session of the
    // account survives.
    expect(fixture.accounts.accounts[0]?.passwordHash).toBe(
      `fake-argon2id$${NEW_PASSWORD}`,
    );
    expect(fixture.sessions.rows.get("session-three")?.isRevoked).toBe(true);
  });

  it("rejects a reset token that was already used", async () => {
    const fixture = seededActiveAccount();

    await fixture.accountService.resetPassword({
      token: PASSWORD_RESET_TOKEN,
      password: NEW_PASSWORD,
      ip: "127.0.0.1"
    });

    const error = await expectAppError(
      () =>
        fixture.accountService.resetPassword({
          token: PASSWORD_RESET_TOKEN,
          password: "Another-Strong-Passphrase-42!",
          ip: "127.0.0.1"
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );
    expect(error.fieldErrors?.[0]?.field).toBe("token");
  });

  it("rejects an expired reset token", async () => {
    const fixture = fixtureWithAccount({
      accountStatus: "ACTIVE",
      passwordResetTokenHash: hashSingleUseToken(PASSWORD_RESET_TOKEN),
      passwordResetExpiresAt: new Date(Date.now() - 60_000),
    });

    await expectAppError(
      () =>
        fixture.accountService.resetPassword({
          token: PASSWORD_RESET_TOKEN,
          password: NEW_PASSWORD,
          ip: "127.0.0.1"
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );
  });

  it("rejects a password that does not satisfy the password policy", async () => {
    const fixture = seededActiveAccount();
    fixture.compromisedPasswords.compromised.add("Password1234!");

    await expectAppError(
      () =>
        fixture.accountService.resetPassword({
          token: PASSWORD_RESET_TOKEN,
          password: "Password1234!",
          ip: "127.0.0.1"
        }),
      ERROR_CODES.COMPROMISED_OR_WEAK_PASSWORD,
    );

    // Nothing was applied: the old password is still in place.
    expect(fixture.accounts.accounts[0]?.passwordHash).toBe(
      `fake-argon2id$${PASSWORD}`,
    );
  });

  it("fails closed when the reset transaction cannot be applied", async () => {
    const fixture = seededActiveAccount();
    fixture.accounts.consumeShouldFail = true;

    await expectAppError(
      () =>
        fixture.accountService.resetPassword({
          token: PASSWORD_RESET_TOKEN,
          password: NEW_PASSWORD,
          ip: "127.0.0.1"
        }),
      ERROR_CODES.SERVICE_UNAVAILABLE,
    );

    // Neither the password nor the sessions changed: the transaction is
    // atomic, so a failed reset leaves the account exactly as it was.
    expect(fixture.accounts.accounts[0]?.passwordHash).toBe(
      `fake-argon2id$${PASSWORD}`,
    );
    expect(fixture.accounts.accounts[0]?.passwordResetTokenHash).toBe(
      hashSingleUseToken(PASSWORD_RESET_TOKEN),
    );
  });

  it("rejects a reset token that expires while the password is hashed", async () => {
    const start = new Date("2026-03-04T09:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(start);

    try {
      const fixture = fixtureWithAccount({
        accountStatus: "ACTIVE",
        passwordHash: `fake-argon2id$${PASSWORD}`,
        passwordResetTokenHash: hashSingleUseToken(PASSWORD_RESET_TOKEN),
        passwordResetExpiresAt: new Date(start.getTime() + 1_000),
      });
      // The login path reads the same `users` row, so the account is seeded
      // there as well: the session fence is checked against it.
      seedTenantUser(fixture);
      const userId = fixture.accounts.accounts[0]?.id as string;
      await fixture.sessions.create(
        {
          id: "session-live",
          userId,
          institutionId: fixture.accounts.accounts[0]?.institutionId ?? null,
          activeRole: RoleCode.STUDENT,
          activeCoordinatorAppointmentId: null,
          mfaVerified: false,
          ipAddress: null,
          userAgent: null,
          inactivityTimeoutMinutes: 60,
          createdAt: new Date(),
          lastActivityAt: new Date(),
          expiresAt: new Date(start.getTime() + 60 * 60_000),
        },
        { passwordHash: `fake-argon2id$${PASSWORD}` },
      );

      // Argon2id takes long enough for the token to expire while it runs; the
      // fake hasher reproduces that by moving the clock past the expiry.
      fixture.hasher.hash = async (plain: string) => {
        vi.setSystemTime(new Date(start.getTime() + 5_000));
        return `fake-argon2id$${plain}`;
      };

      await expectAppError(
        () =>
          fixture.accountService.resetPassword({
            token: PASSWORD_RESET_TOKEN,
            password: NEW_PASSWORD,
            ip: "127.0.0.1"
          }),
        ERROR_CODES.VALIDATION_ERROR,
      );

      // The conditional write — the one that also revokes the sessions —
      // was compared against the time it actually ran: nothing applied.
      expect(fixture.accounts.accounts[0]?.passwordHash).toBe(
        `fake-argon2id$${PASSWORD}`,
      );
      expect(fixture.accounts.accounts[0]?.passwordResetTokenHash).toBe(
        hashSingleUseToken(PASSWORD_RESET_TOKEN),
      );
      expect(fixture.sessions.rows.get("session-live")?.isRevoked).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("AccountService dispatch rate limit (H-1)", () => {
  it("suppresses a forgot-password dispatch with the generic acknowledgement and zero outbox writes", async () => {
    const fixture = fixtureWithAccount({
      accountStatus: "ACTIVE",
      passwordHash: `fake-argon2id$${PASSWORD}`,
    });
    fixture.protection.dispatchAllowed = false;

    await expect(
      fixture.accountService.requestPasswordReset({
        identifier: "Tunde.Adewale@Unilag.edu.ng",
        institutionCode: "UNILAG",
        ip: "198.51.100.7",
      }),
    ).resolves.toBeUndefined();

    // Suppressed before any account lookup or outbox insert.
    expect(fixture.accounts.issuedResets).toHaveLength(0);
    expect(fixture.protection.dispatchCalls).toEqual([
      { ip: "198.51.100.7", identifier: "tunde.adewale@unilag.edu.ng" },
    ]);
    // The dispatch path never touches the login-failure counters.
    expect(fixture.protection.acquireCalls).toBe(0);
    expect(fixture.protection.failures).toHaveLength(0);
    expect(fixture.protection.successes).toHaveLength(0);
  });

  it("suppresses activation with a response identical to an unknown token", async () => {
    const fixture = fixtureWithAccount();
    fixture.protection.dispatchAllowed = false;

    const suppressed = await expectAppError(
      () =>
        fixture.accountService.activate({
          token: INVITATION_TOKEN,
          password: NEW_PASSWORD,
          ip: "198.51.100.7",
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );

    // Control: the same call with the window open but an unknown token.
    fixture.protection.dispatchAllowed = true;
    const unknownToken = await expectAppError(
      () =>
        fixture.accountService.activate({
          token: "not-a-real-token",
          password: NEW_PASSWORD,
          ip: "198.51.100.7",
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );

    expect(suppressed.message).toBe(unknownToken.message);
    expect(suppressed.message).toBe(
      "The activation token is invalid or has expired.",
    );
    // The invitation was never consumed.
    expect(fixture.accounts.accounts[0]?.accountStatus).toBe("INVITED");
  });

  it("suppresses a password-reset completion with the generic token error", async () => {
    const fixture = fixtureWithAccount({
      accountStatus: "ACTIVE",
      passwordHash: `fake-argon2id$${PASSWORD}`,
      passwordResetTokenHash: hashSingleUseToken(PASSWORD_RESET_TOKEN),
      passwordResetExpiresAt: new Date(Date.now() + 60_000),
    });
    fixture.protection.dispatchAllowed = false;

    const suppressed = await expectAppError(
      () =>
        fixture.accountService.resetPassword({
          token: PASSWORD_RESET_TOKEN,
          password: NEW_PASSWORD,
          ip: "198.51.100.7",
        }),
      ERROR_CODES.VALIDATION_ERROR,
    );

    expect(suppressed.message).toBe(
      "The password reset token is invalid or has expired.",
    );
    // Suppressed before the conditional write: the stored hash is untouched.
    expect(fixture.accounts.accounts[0]?.passwordHash).toBe(
      `fake-argon2id$${PASSWORD}`,
    );
  });

  it("fails closed with a retryable error when the limiter store is unavailable", async () => {
    const fixture = fixtureWithAccount({ accountStatus: "ACTIVE" });
    fixture.protection.dispatchShouldFail = true;

    await expectAppError(
      () =>
        fixture.accountService.requestPasswordReset({
          identifier: "tunde.adewale@unilag.edu.ng",
          ip: "198.51.100.7",
        }),
      ERROR_CODES.SERVICE_UNAVAILABLE,
    );
    expect(fixture.accounts.issuedResets).toHaveLength(0);
  });
});
