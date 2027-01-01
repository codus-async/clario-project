import {
  RoleCode,
  type CoordinatorScopeContext,
  type UUID,
} from "@clario/shared-contracts";

import { EnvironmentSchema } from "../../../config/env.js";
import {
  resolveAuthConfig,
  type AuthConfig,
} from "../../../modules/auth/auth.config.js";
import { AccountService } from "../../../modules/auth/auth.account.service.js";
import type { CompromisedPasswordChecker } from "../../../modules/auth/auth.password-policy.js";
import type {
  AccountRecord,
  AccountRepository,
  ActivateAccountInput,
  ConsumePasswordResetInput,
  ConsumePasswordResetResult,
  EnrollMfaInput,
  InstitutionRecord,
  InstitutionRepository,
  IssuePasswordResetInput,
  LoginProtectionStore,
  LoginUserRecord,
  MfaEnrollmentState,
  MfaRepository,
  NewSessionRow,
  PasswordHasher,
  ProtectionCheckResult,
  RoleAssignmentRepository,
  SessionContextPatch,
  SessionCreationResult,
  SessionCredentialFence,
  SessionRecord,
  SessionRepository,
  SessionStore,
  SubscriptionStateRecord,
  UserRepository,
  VerificationSlot,
} from "../../../modules/auth/auth.ports.js";
import { AuthService } from "../../../modules/auth/auth.service.js";
import { hashSingleUseToken } from "../../../modules/auth/auth.token.js";
import type { SessionState } from "../../../modules/auth/auth.types.js";

export const testAuthConfig: AuthConfig = resolveAuthConfig(
  EnvironmentSchema.parse({
    NODE_ENV: "test",
    PORT: "3000",
    DATABASE_URL: "postgresql://user:pass@localhost:5432/clario",
    DIRECT_URL: "postgresql://user:pass@localhost:5432/clario",
    REDIS_URL: "redis://localhost:6379",
    LOG_LEVEL: "info",
    OUTBOX_PAYLOAD_ENCRYPTION_KEY:
      "Y2xhcmlvLWRldi1vbmx5LXBheWxvYWQta2V5LTAwMDA=",
    // The dispatch window (H-1) is exercised directly against the store in
    // its own test; keep the app-level cap out of the way of the shared
    // integration fixtures, which legitimately hit the endpoints several
    // times from one IP.
    LOGIN_DISPATCH_MAX_PER_WINDOW: "1000",
    LOGIN_DISPATCH_MAX_PER_WINDOW_GLOBAL: "10000",
  }),
);

export class FakePasswordHasher implements PasswordHasher {
  verifyCalls = 0;
  dummyCalls = 0;

  async hash(plain: string): Promise<string> {
    return `fake-argon2id$${plain}`;
  }

  async verify(storedHash: string, plain: string): Promise<boolean> {
    this.verifyCalls += 1;
    return storedHash === `fake-argon2id$${plain}`;
  }

  async verifyDummy(): Promise<boolean> {
    this.dummyCalls += 1;
    return false;
  }
}

export class FakeUserRepository implements UserRepository {
  users: LoginUserRecord[] = [];
  /** Last authenticated timestamps, keyed by user id. */
  lastLoginAt = new Map<string, Date>();
  recordLoginShouldFail = false;

  async findLoginCandidates(
    identifier: string,
    institutionId?: UUID,
  ): Promise<LoginUserRecord[]> {
    const needle = identifier.toLowerCase();
    return this.users
      .filter(
        (user) =>
          (institutionId === undefined || user.institutionId === institutionId) &&
          (user.email.toLowerCase() === needle ||
            (user.institutionalIdNumber?.toLowerCase() ?? "") === needle),
      )
      .slice(0, 2);
  }

  async findById(userId: UUID): Promise<LoginUserRecord | null> {
    return this.users.find((user) => user.id === userId) ?? null;
  }

  async recordLogin(userId: UUID, at: Date): Promise<void> {
    if (this.recordLoginShouldFail) {
      throw new Error("postgres unavailable");
    }
    this.lastLoginAt.set(userId, at);
  }
}

export class FakeInstitutionRepository implements InstitutionRepository {
  institutions: InstitutionRecord[] = [];

  async findByCode(codeSlug: string): Promise<InstitutionRecord | null> {
    const needle = codeSlug.toLowerCase();
    return (
      this.institutions.find(
        (institution) => institution.codeSlug.toLowerCase() === needle,
      ) ?? null
    );
  }

  async findById(institutionId: UUID): Promise<InstitutionRecord | null> {
    return (
      this.institutions.find(
        (institution) => institution.id === institutionId,
      ) ?? null
    );
  }

  /** Programmable F-03 state per institution id; absent = no subscription. */
  subscriptionStates = new Map<string, SubscriptionStateRecord>();

  async findSubscriptionState(
    institution: InstitutionRecord,
  ): Promise<SubscriptionStateRecord | null> {
    return this.subscriptionStates.get(institution.id) ?? null;
  }
}

export class FakeRoleAssignmentRepository implements RoleAssignmentRepository {
  roles = new Map<string, RoleCode[]>();
  coordinatorScopes = new Map<string, CoordinatorScopeContext[]>();
  /** Simulates a datastore outage during role/scope revalidation. */
  findActiveRolesShouldFail = false;
  findCoordinatorScopesShouldFail = false;

  async findActiveRoles(
    userId: UUID,
    institutionId: UUID,
  ): Promise<RoleCode[]> {
    if (this.findActiveRolesShouldFail) {
      throw new Error("postgres unavailable");
    }
    return [...(this.roles.get(`${userId}:${institutionId}`) ?? [])];
  }

  async findCoordinatorScopes(
    userId: UUID,
    institutionId: UUID,
  ): Promise<CoordinatorScopeContext[]> {
    if (this.findCoordinatorScopesShouldFail) {
      throw new Error("postgres unavailable");
    }
    return [
      ...(this.coordinatorScopes.get(`${userId}:${institutionId}`) ?? []),
    ];
  }
}

interface StoredSessionRow extends NewSessionRow {
  isRevoked: boolean;
  revokedReason: string | null;
}

export class FakeSessionRepository implements SessionRepository {
  rows = new Map<string, StoredSessionRow>();
  createShouldFail = false;
  markRevokedShouldFail = false;
  updateContextShouldFail = false;
  /**
   * Resolves the *current* password hash of an account. The real adapter
   * fences the session row on `users.password_hash`; the fake resolves the
   * same value through the shared `users` table.
   */
  credentialHashOf: (userId: UUID) => string | null = () => null;

  async create(
    row: NewSessionRow,
    fence: SessionCredentialFence,
  ): Promise<SessionCreationResult> {
    if (this.createShouldFail) {
      throw new Error("postgres unavailable");
    }

    const currentHash = this.credentialHashOf(row.userId);
    if (currentHash === null || currentHash !== fence.passwordHash) {
      // The credential changed underneath the login: no session row.
      return { created: false, reason: "CREDENTIAL_CHANGED" };
    }

    this.rows.set(row.id, { ...row, isRevoked: false, revokedReason: null });
    return { created: true };
  }

  async findById(sessionId: UUID): Promise<SessionRecord | null> {
    const row = this.rows.get(sessionId);
    if (row === undefined) {
      return null;
    }
    return { ...row };
  }

  async markRevoked(sessionId: UUID, reason: string): Promise<void> {
    if (this.markRevokedShouldFail) {
      throw new Error("postgres unavailable");
    }
    const row = this.rows.get(sessionId);
    if (row !== undefined) {
      row.isRevoked = true;
      row.revokedReason = reason;
    }
  }

  async touchActivity(sessionId: UUID, at: Date): Promise<void> {
    const row = this.rows.get(sessionId);
    if (row !== undefined) {
      row.lastActivityAt = at;
    }
  }

  /**
   * Mirrors the real adapter: only *present* patch fields are written, a
   * missing or revoked row reports `false`, and a failure flag lets a test
   * exercise the compensating-revert path of the service.
   */
  async updateContext(
    sessionId: UUID,
    patch: SessionContextPatch,
  ): Promise<boolean> {
    if (this.updateContextShouldFail) {
      throw new Error("postgres unavailable");
    }
    const row = this.rows.get(sessionId);
    if (row === undefined || row.isRevoked) {
      return false;
    }
    if (patch.activeRole !== undefined) {
      row.activeRole = patch.activeRole;
    }
    if (patch.activeCoordinatorAppointmentId !== undefined) {
      row.activeCoordinatorAppointmentId = patch.activeCoordinatorAppointmentId;
    }
    if (patch.mfaVerified !== undefined) {
      row.mfaVerified = patch.mfaVerified;
    }
    if (patch.inactivityTimeoutMinutes !== undefined) {
      row.inactivityTimeoutMinutes = patch.inactivityTimeoutMinutes;
    }
    return true;
  }

  /**
   * Revokes every live session of an account. The real adapter performs
   * this write inside the password-reset transaction; the fake exposes it
   * so the fake account repository can emulate the same transaction.
   */
  revokeSessionsOfUser(userId: UUID, reason: string): UUID[] {
    const revoked: UUID[] = [];
    for (const row of this.rows.values()) {
      if (row.userId === userId && !row.isRevoked) {
        row.isRevoked = true;
        row.revokedReason = reason;
        revoked.push(row.id);
      }
    }
    return revoked;
  }
}

export class FakeSessionStore implements SessionStore {
  states = new Map<string, SessionState>();
  ttls = new Map<string, number>();
  setShouldFail = false;
  deleteShouldFail = false;

  async get(sessionId: UUID): Promise<SessionState | null> {
    return this.states.get(sessionId) ?? null;
  }

  async set(state: SessionState, ttlSeconds: number): Promise<void> {
    if (this.setShouldFail) {
      throw new Error("redis unavailable");
    }
    this.states.set(state.sessionId, state);
    this.ttls.set(state.sessionId, ttlSeconds);
  }

  async delete(sessionId: UUID): Promise<void> {
    if (this.deleteShouldFail) {
      throw new Error("redis unavailable");
    }
    this.states.delete(sessionId);
    this.ttls.delete(sessionId);
  }
}

export class FakeProtectionStore implements LoginProtectionStore {
  locked = false;
  retryAfterSeconds: number | null = null;
  failures: Array<{ ip: string; identifier: string }> = [];
  successes: Array<{ ip: string; identifier: string }> = [];
  /** Set to a finite number to simulate an exhausted verification cap. */
  maxConcurrentVerifications: number = Number.POSITIVE_INFINITY;
  acquireCalls = 0;
  releaseCalls = 0;
  acquireShouldFail = false;
  /** Set to `false` to simulate an exhausted dispatch window (H-1). */
  dispatchAllowed = true;
  dispatchShouldFail = false;
  dispatchCalls: Array<{ ip: string; identifier?: string }> = [];
  private readonly heldTokens = new Set<string>();
  private tokenCounter = 0;

  async check(): Promise<ProtectionCheckResult> {
    return {
      locked: this.locked,
      retryAfterSeconds: this.retryAfterSeconds,
    };
  }

  async recordFailure(input: { ip: string; identifier: string }): Promise<void> {
    this.failures.push(input);
  }

  async recordSuccess(input: { ip: string; identifier: string }): Promise<void> {
    this.successes.push(input);
  }

  async acquireVerificationSlot(): Promise<VerificationSlot | null> {
    this.acquireCalls += 1;
    if (this.acquireShouldFail) {
      throw new Error("redis unavailable");
    }
    if (this.heldTokens.size >= this.maxConcurrentVerifications) {
      return null;
    }
    this.tokenCounter += 1;
    const token = `slot-${String(this.tokenCounter)}`;
    this.heldTokens.add(token);
    return { token };
  }

  async releaseVerificationSlot(
    _input: { ip: string; identifier: string },
    slot: VerificationSlot,
  ): Promise<void> {
    this.releaseCalls += 1;
    this.heldTokens.delete(slot.token);
  }

  async acquireDispatchSlot(input: {
    ip: string;
    identifier?: string;
  }): Promise<boolean> {
    if (this.dispatchShouldFail) {
      throw new Error("redis unavailable");
    }
    this.dispatchCalls.push(input);
    return this.dispatchAllowed;
  }
}

/**
 * In-memory {@link MfaRepository}. The seed is held in clear text (the
 * cipher lives in the real adapter only), enrollment overwrites whatever
 * was there before, and a recovery code is removed on consumption so
 * single-use behaves exactly like the conditional write in PostgreSQL.
 */
export class FakeMfaRepository implements MfaRepository {
  private readonly enrollments = new Map<
    string,
    { secret: string; digests: string[] }
  >();
  findShouldFail = false;
  enrollShouldFail = false;
  /** Forces `enroll` to report a vanished/deactivated account. */
  enrollReturnsFalse = false;
  consumeShouldFail = false;
  countShouldFail = false;
  /** Simulates an enrolled account whose stored seed cannot be decrypted. */
  corruptSecretFor = new Set<string>();
  /**
   * Mirrors the `users.mfa_enrolled = true` write the real adapter performs
   * in the same statement as the seed/recovery-code upsert.
   */
  applyMfaEnrollment: (userId: UUID) => void = () => {};
  /**
   * Mirrors the `mfa_enrolled = false` fence in the real adapter's WHERE
   * clause (C-1): once an account is enrolled, later writes match zero rows.
   */
  mfaEnrolled: (userId: UUID) => boolean = () => false;
  /** Successful seed writes — the concurrency test asserts exactly one. */
  enrollWrites = 0;

  async findEnrollment(userId: UUID): Promise<MfaEnrollmentState> {
    if (this.findShouldFail) {
      throw new Error("postgres unavailable");
    }
    const record = this.enrollments.get(userId);
    if (record === undefined) {
      return { enrolled: false, secret: null };
    }
    if (this.corruptSecretFor.has(userId)) {
      return { enrolled: true, secret: null };
    }
    return { enrolled: true, secret: record.secret };
  }

  async enroll(input: EnrollMfaInput): Promise<boolean> {
    if (this.enrollShouldFail) {
      throw new Error("postgres unavailable");
    }
    if (this.enrollReturnsFalse) {
      return false;
    }
    if (this.mfaEnrolled(input.userId)) {
      // Fenced like `updateMany({ ..., mfa_enrolled: false })`: the account
      // already carries a seed, so this writer loses.
      return false;
    }
    this.enrollWrites += 1;
    this.enrollments.set(input.userId, {
      secret: input.secret,
      digests: [...input.recoveryCodeHashes],
    });
    this.applyMfaEnrollment(input.userId);
    return true;
  }

  async consumeRecoveryCode(
    userId: UUID,
    codeDigest: string,
    _now: Date,
  ): Promise<boolean> {
    if (this.consumeShouldFail) {
      throw new Error("postgres unavailable");
    }
    const record = this.enrollments.get(userId);
    if (record === undefined) {
      return false;
    }
    const index = record.digests.indexOf(codeDigest);
    if (index < 0) {
      return false;
    }
    record.digests.splice(index, 1);
    return true;
  }

  async countRecoveryCodes(userId: UUID): Promise<number> {
    if (this.countShouldFail) {
      throw new Error("postgres unavailable");
    }
    return this.enrollments.get(userId)?.digests.length ?? 0;
  }

  /** Test helper: the recovery-code digests still unused, or `null`. */
  digestsOf(userId: UUID): string[] | null {
    return this.enrollments.get(userId)?.digests ?? null;
  }
}

export interface FakeAuthFixture {
  service: AuthService;
  accountService: AccountService;
  hasher: FakePasswordHasher;
  users: FakeUserRepository;
  accounts: FakeAccountRepository;
  institutions: FakeInstitutionRepository;
  roles: FakeRoleAssignmentRepository;
  sessions: FakeSessionRepository;
  sessionStore: FakeSessionStore;
  protection: FakeProtectionStore;
  mfa: FakeMfaRepository;
  compromisedPasswords: FakeCompromisedPasswordChecker;
  config: AuthConfig;
}

/**
 * Account record of the fake repository. It carries the password hash on
 * top of the port record so tests can assert what was stored.
 */
export interface FakeAccountRecord extends AccountRecord {
  passwordHash: string | null;
}

/**
 * In-memory {@link AccountRepository}. The conditional-write semantics of
 * the real adapter are reproduced faithfully: the single-use guarantees of
 * the activation and password-reset tokens are enforced here, not only in
 * PostgreSQL.
 */
export class FakeAccountRepository implements AccountRepository {
  accounts: FakeAccountRecord[] = [];
  /** Every password-reset issuance, including the raw token. */
  issuedResets: IssuePasswordResetInput[] = [];
  /** Makes the reset transaction fail. */
  consumeShouldFail = false;
  /**
   * Applies the new password to the shared `users` table — the real
   * adapter writes `users.password_hash` in the reset transaction.
   */
  applyPasswordHash: (userId: UUID, passwordHash: string) => void = () => {};
  /**
   * Revokes the sessions of the account — the real adapter writes
   * `user_sessions.is_revoked` in the *same* transaction as the password.
   */
  revokeSessionsOfUser: (userId: UUID, reason: string) => UUID[] = () => [];

  async findByInvitationTokenHash(
    tokenHash: string,
  ): Promise<AccountRecord | null> {
    return (
      this.accounts.find(
        (account) => account.invitationTokenHash === tokenHash,
      ) ?? null
    );
  }

  async findByPasswordResetTokenHash(
    tokenHash: string,
  ): Promise<AccountRecord | null> {
    return (
      this.accounts.find(
        (account) => account.passwordResetTokenHash === tokenHash,
      ) ?? null
    );
  }

  async findActiveByIdentifier(
    identifier: string,
    institutionId?: UUID,
  ): Promise<AccountRecord | null> {
    const needle = identifier.toLowerCase();
    const matches = this.accounts.filter(
      (account) =>
        account.accountStatus === "ACTIVE" &&
        (institutionId === undefined ||
          account.institutionId === institutionId) &&
        account.email.toLowerCase() === needle,
    );

    // More than one match is an ambiguous tenant and must be
    // indistinguishable from "no account".
    return matches.length === 1 ? (matches[0] as AccountRecord) : null;
  }

  async activateAccount(input: ActivateAccountInput): Promise<boolean> {
    const account = this.accounts.find(
      (candidate) => candidate.id === input.userId,
    );
    if (account === undefined) {
      return false;
    }
    if (account.accountStatus !== "INVITED") {
      return false;
    }
    if (account.invitationTokenHash !== input.invitationTokenHash) {
      return false;
    }
    if (
      account.invitationExpiresAt === null ||
      account.invitationExpiresAt.getTime() <= input.now.getTime()
    ) {
      return false;
    }

    account.accountStatus = "ACTIVE";
    account.passwordHash = input.passwordHash;
    account.mfaRequired = input.mfaRequired;
    account.invitationTokenHash = null;
    account.invitationExpiresAt = null;
    // The activation writes `users.password_hash` — the same row the login
    // path reads.
    this.applyPasswordHash(input.userId, input.passwordHash);
    return true;
  }

  async issuePasswordReset(input: IssuePasswordResetInput): Promise<void> {
    const account = this.accounts.find(
      (candidate) => candidate.id === input.userId,
    );
    if (account === undefined) {
      return;
    }

    account.passwordResetTokenHash = input.tokenHash;
    account.passwordResetExpiresAt = input.expiresAt;
    this.issuedResets.push(input);
  }

  async consumePasswordReset(
    input: ConsumePasswordResetInput,
  ): Promise<ConsumePasswordResetResult> {
    if (this.consumeShouldFail) {
      throw new Error("postgres unavailable");
    }

    const account = this.accounts.find(
      (candidate) => candidate.id === input.userId,
    );
    if (account === undefined) {
      return { applied: false, revokedSessionIds: [] };
    }
    if (account.passwordResetTokenHash !== input.tokenHash) {
      return { applied: false, revokedSessionIds: [] };
    }
    if (
      account.passwordResetExpiresAt === null ||
      account.passwordResetExpiresAt.getTime() <= input.now.getTime()
    ) {
      return { applied: false, revokedSessionIds: [] };
    }

    account.passwordHash = input.passwordHash;
    account.passwordResetTokenHash = null;
    account.passwordResetExpiresAt = null;

    // The password write and the session revocation are one transaction in
    // the real adapter; the fake applies both and reports the revoked
    // sessions the way the adapter does.
    this.applyPasswordHash(input.userId, input.passwordHash);
    const revokedSessionIds = this.revokeSessionsOfUser(
      input.userId,
      input.revokeReason,
    );

    return { applied: true, revokedSessionIds };
  }
}

/**
 * Compromised-password checker stub. The real screener is exercised by its
 * own unit test; the fake only lets a test declare a password compromised.
 */
export class FakeCompromisedPasswordChecker implements CompromisedPasswordChecker {
  compromised = new Set<string>();
  checked: string[] = [];

  async isCompromised(password: string): Promise<boolean> {
    this.checked.push(password);
    return this.compromised.has(password);
  }
}

export function createFakeAuthFixture(): FakeAuthFixture {
  const hasher = new FakePasswordHasher();
  const users = new FakeUserRepository();
  const accounts = new FakeAccountRepository();
  const institutions = new FakeInstitutionRepository();
  const roles = new FakeRoleAssignmentRepository();
  const sessions = new FakeSessionRepository();
  const sessionStore = new FakeSessionStore();
  const protection = new FakeProtectionStore();
  const mfa = new FakeMfaRepository();
  const compromisedPasswords = new FakeCompromisedPasswordChecker();

  const service = new AuthService({
    config: testAuthConfig,
    hasher,
    users,
    institutions,
    roles,
    sessions,
    sessionStore,
    protection,
    mfa,
  });

  const accountService = new AccountService({
    config: testAuthConfig,
    hasher,
    accounts,
    institutions,
    roles,
    sessionStore,
    compromisedPasswords,
    protection,
  });

  // The `users` table is shared by the login path and the account-lifecycle
  // path: the fake repositories are wired to each other so a password reset
  // changes the hash the session fence is checked against.
  sessions.credentialHashOf = (userId: UUID) =>
    users.users.find((user) => user.id === userId)?.passwordHash ?? null;

  accounts.applyPasswordHash = (userId: UUID, passwordHash: string) => {
    const user = users.users.find((candidate) => candidate.id === userId);
    if (user !== undefined) {
      user.passwordHash = passwordHash;
    }
  };

  // The real MFA adapter sets users.mfa_enrolled in the same write as the
  // seed/recovery codes; reflect that on the shared users table so a later
  // login sees the account as enrolled, just as it would in PostgreSQL.
  mfa.applyMfaEnrollment = (userId: UUID) => {
    const user = users.users.find((candidate) => candidate.id === userId);
    if (user !== undefined) {
      user.mfaEnrolled = true;
    }
  };

  // …and the adapter's write is fenced on mfa_enrolled = false, so the fake
  // must refuse once the shared users table says the account is enrolled.
  mfa.mfaEnrolled = (userId: UUID) =>
    users.users.find((candidate) => candidate.id === userId)?.mfaEnrolled ===
    true;

  accounts.revokeSessionsOfUser = (userId: UUID, reason: string) =>
    sessions.revokeSessionsOfUser(userId, reason);

  return {
    service,
    accountService,
    hasher,
    users,
    accounts,
    institutions,
    roles,
    sessions,
    sessionStore,
    protection,
    mfa,
    compromisedPasswords,
    config: testAuthConfig,
  };
}

export const INSTITUTION_ID = "11111111-1111-4111-8111-111111111111";
export const USER_ID = "22222222-2222-4222-8222-222222222222";

export function seedInstitution(
  fixture: FakeAuthFixture,
  overrides: Partial<InstitutionRecord> = {},
): InstitutionRecord {
  const institution: InstitutionRecord = {
    id: INSTITUTION_ID,
    name: "University of Lagos",
    codeSlug: "UNILAG",
    timezoneIana: "Africa/Lagos",
    accountStatus: "ACTIVE",
    ...overrides,
  };
  fixture.institutions.institutions.push(institution);
  return institution;
}

export function seedTenantUser(
  fixture: FakeAuthFixture,
  overrides: Partial<LoginUserRecord> = {},
): LoginUserRecord {
  const user: LoginUserRecord = {
    id: USER_ID,
    institutionId: INSTITUTION_ID,
    isPlatformAdmin: false,
    fullName: "Dr. Tunde Adewale",
    email: "tunde.adewale@unilag.edu.ng",
    institutionalIdNumber: "UNILAG/STAFF/0042",
    accountStatus: "ACTIVE",
    passwordHash: "fake-argon2id$Correct-Horse-Battery-Staple-99!",
    mfaRequired: false,
    mfaEnrolled: false,
    ...overrides,
  };
  fixture.users.users.push(user);
  return user;
}

export function seedRoles(
  fixture: FakeAuthFixture,
  roles: RoleCode[],
  userId: UUID = USER_ID,
  institutionId: UUID = INSTITUTION_ID,
): void {
  fixture.roles.roles.set(`${userId}:${institutionId}`, [...roles]);
}

export function coordinatorScope(
  overrides: Partial<CoordinatorScopeContext> = {},
): CoordinatorScopeContext {
  return {
    appointmentId: "33333333-3333-4333-8333-333333333333",
    programmeId: "44444444-4444-4444-8444-444444444444",
    programmeName: "B.Sc. Computer Science",
    programmeCode: "CSC",
    departmentId: "55555555-5555-4555-8555-555555555555",
    academicSessionId: "66666666-6666-4666-8666-666666666666",
    academicSessionLabel: "2026/2027",
    ...overrides,
  };
}

export function seedCoordinatorScopes(
  fixture: FakeAuthFixture,
  scopes: CoordinatorScopeContext[],
  userId: UUID = USER_ID,
  institutionId: UUID = INSTITUTION_ID,
): void {
  fixture.roles.coordinatorScopes.set(
    `${userId}:${institutionId}`,
    [...scopes],
  );
}

export const PASSWORD = "Correct-Horse-Battery-Staple-99!";

/** Documented `POST /api/v1/auth/login` request body (`LoginRequestDto`). */
export const LOGIN_BODY = {
  identifier: "tunde.adewale@unilag.edu.ng",
  password: PASSWORD,
  institutionCode: "UNILAG",
};

/** Service-level login input: the body fields plus request metadata. */
export const LOGIN_PAYLOAD = {
  ...LOGIN_BODY,
  ip: "203.0.113.10",
  userAgent: "vitest",
};

/** Raw single-use tokens used by the account-lifecycle tests. */
export const INVITATION_TOKEN = "invitation-token-for-tests";
export const PASSWORD_RESET_TOKEN = "password-reset-token-for-tests";

/**
 * Seeds a runtime session state in the fake Redis store.
 */
export function seedSessionState(
  fixture: FakeAuthFixture,
  sessionId: UUID,
  overrides: Partial<SessionState> = {},
): SessionState {
  const state: SessionState = {
    sessionId,
    userId: USER_ID,
    fullName: "Dr. Tunde Adewale",
    email: "tunde.adewale@unilag.edu.ng",
    institutionalIdNumber: "UNILAG/STAFF/0042",
    institutionId: INSTITUTION_ID,
    institutionName: "University of Lagos",
    institutionCode: "UNILAG",
    institutionTimezone: "Africa/Lagos",
    subscriptionStatus: null,
    gracePeriodEndsAtUtc: null,
    assignedRoles: [RoleCode.STUDENT],
    activeRole: RoleCode.STUDENT,
    mfaRequired: false,
    mfaEnrolled: false,
    mfaVerified: false,
    coordinatorAppointments: [],
    activeCoordinatorScope: null,
    inactivityTimeoutMinutes: 60,
    createdAtUtc: new Date().toISOString(),
    expiresAtUtc: new Date(Date.now() + 60 * 60_000).toISOString(),
    lastActivityAtUtc: new Date().toISOString(),
    ...overrides,
  };

  fixture.sessionStore.states.set(state.sessionId, state);
  fixture.sessionStore.ttls.set(state.sessionId, 60 * 60);
  return state;
}

/**
 * Seeds an account for the account-lifecycle flows. The default is an
 * *invited* account with a live invitation token — the state an account
 * holds between the invitation and the activation.
 */
export function seedAccount(
  fixture: FakeAuthFixture,
  overrides: Partial<FakeAccountRecord> = {},
): FakeAccountRecord {
  const account: FakeAccountRecord = {
    id: USER_ID,
    institutionId: INSTITUTION_ID,
    isPlatformAdmin: false,
    fullName: "Dr. Tunde Adewale",
    email: "tunde.adewale@unilag.edu.ng",
    accountStatus: "INVITED",
    mfaRequired: false,
    invitationTokenHash: hashSingleUseToken(INVITATION_TOKEN),
    invitationExpiresAt: new Date(Date.now() + 24 * 60 * 60_000),
    passwordResetTokenHash: null,
    passwordResetExpiresAt: null,
    passwordHash: null,
    ...overrides,
  };
  fixture.accounts.accounts.push(account);
  return account;
}
