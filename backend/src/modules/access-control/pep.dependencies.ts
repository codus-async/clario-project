import type { RequestHandler } from "express";

import { AuditWriter } from "../../infrastructure/audit/audit-writer.js";
import { baseLogger } from "../../infrastructure/logging/logger.js";
import { authConfig, authService } from "../auth/auth.dependencies.js";
import { createPepSecurityEventSink } from "./pep.audit-sink.js";
import {
  createPolicyEnforcementPoint,
  withRequestTenantTransaction,
} from "./pep.middleware.js";

/**
 * Production wiring of the F-66 Policy Enforcement Point: the real
 * `AuthService` resolves sessions from Redis/PostgreSQL, the F-64
 * per-role inactivity config drives gate 1, and every denial is appended
 * to the F-82 audit chain (and logged) via the security-event sink
 * (FR-231).
 */
export const policyEnforcementPoint: RequestHandler =
  createPolicyEnforcementPoint({
    session: authService,
    authConfig,
    securityEvents: createPepSecurityEventSink({
      auditWriter: new AuditWriter(),
      logger: baseLogger,
    }),
  });

export { withRequestTenantTransaction };
