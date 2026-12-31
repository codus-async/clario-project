import type { RequestHandler, Router } from "express";

import { env } from "../../config/env.js";
import { AccountService } from "../../modules/auth/auth.account.service.js";
import { Argon2PasswordHasher } from "../../infrastructure/auth/argon2-password-hasher.js";
import { LocalCompromisedPasswordChecker } from "../../infrastructure/auth/compromised-password-checker.js";
import { PrismaAccountRepository } from "../../infrastructure/auth/prisma-account.repository.js";
import {
  PrismaInstitutionRepository,
  PrismaRoleAssignmentRepository,
  PrismaUserRepository,
} from "../../infrastructure/auth/prisma-identity.repository.js";
import { PrismaMfaRepository } from "../../infrastructure/auth/prisma-mfa.repository.js";
import { PrismaSessionRepository } from "../../infrastructure/auth/prisma-session.repository.js";
import { RedisLoginProtectionStore } from "../../infrastructure/auth/redis-login-protection.store.js";
import { RedisSessionStore } from "../../infrastructure/auth/redis-session.store.js";
import { redis } from "../../infrastructure/redis/redis.js";
import { resolveAuthConfig, type AuthConfig } from "./auth.config.js";
import {
  createMfaRouteGuard,
  createRequireMfaVerified,
  createRequireSession,
} from "./auth.middleware.js";
import { createAuthRouter } from "./auth.routes.js";
import { AuthService } from "./auth.service.js";
import {
  DEFAULT_PEP_OPTIONS,
  isEnforcedPath,
  isExemptPath,
} from "../access-control/pep.policy.js";

export const authConfig: AuthConfig = resolveAuthConfig(env);

const hasher = new Argon2PasswordHasher();
const users = new PrismaUserRepository();
const institutions = new PrismaInstitutionRepository();
const roles = new PrismaRoleAssignmentRepository();
const sessions = new PrismaSessionRepository();
const sessionStore = new RedisSessionStore(redis);
// One store instance serves both services: login failure counters and the
// lifecycle dispatch window (H-1) share the same Redis client and config.
const protection = new RedisLoginProtectionStore(redis, authConfig.protection);

export const authService = new AuthService({
  config: authConfig,
  hasher,
  users,
  institutions,
  roles,
  sessions,
  sessionStore,
  protection,
  mfa: new PrismaMfaRepository(),
});

export const accountService = new AccountService({
  config: authConfig,
  hasher,
  accounts: new PrismaAccountRepository(),
  institutions,
  roles,
  sessionStore,
  compromisedPasswords: new LocalCompromisedPasswordChecker(),
  protection,
});

export const authRouter: Router = createAuthRouter(
  authService,
  accountService,
  authConfig,
);

/** Session middleware for protected routes (F-64). */
export const requireSession: RequestHandler =
  createRequireSession(authService);

/**
 * Route guard that blocks full access until the MFA challenge of a
 * mandatory-MFA account has been completed (SEC-06).
 */
export const requireMfaVerified: RequestHandler =
  createRequireMfaVerified(authService);

/**
 * App-level MFA gate (M-3, FR-048): covers every path the PEP does not
 * gate — the PEP-exempt `/api/v1/auth` prefix (minus the PRE_MFA allowlist)
 * and anything mounted outside `/api/v1` — so no protected route reaches a
 * handler with an unverified mandatory-MFA session.
 */
export const mfaRouteGuard: RequestHandler = createMfaRouteGuard({
  authService,
  isPepCovered: (path) =>
    isEnforcedPath(path, DEFAULT_PEP_OPTIONS) &&
    !isExemptPath(path, DEFAULT_PEP_OPTIONS),
});

/** Stacked after `requireSession` where SEC-06 demands a verified MFA state. */
export { createRequireMfaVerified };
