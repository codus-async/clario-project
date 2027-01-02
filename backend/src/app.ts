import express, { type Express } from "express";

import { env } from "./config/env.js";
import { institutionTimezoneMiddleware } from "./middleware/institution-timezone.middleware.js";
import { requestContextMiddleware } from "./middleware/request-context.middleware.js";
import { errorHandler } from "./middleware/error-handler.js";
import { healthRouter } from "./modules/health/health.routes.js";
import {
  authRouter,
  mfaRouteGuard,
} from "./modules/auth/auth.dependencies.js";
import { policyEnforcementPoint } from "./modules/access-control/pep.dependencies.js";
import {
  billingRouter,
  institutionBillingRouter,
} from "./modules/billing/billing.dependencies.js";
import { institutionRouter } from "./modules/institution/institution.dependencies.js";
import { platformRouter } from "./modules/platform/platform.dependencies.js";
import {
  coordinatorRouter,
  projectsRouter,
  supervisorRouter,
} from "./modules/coordinator/coordinator.dependencies.js";
import {
  coordinatorAssessmentStructureRouter,
  coordinatorExtensionsRouter,
  coordinatorLatePenaltiesRouter,
  documentsRouter,
  examinerMaterialRouter,
  groupSharedDocumentsRouter,
  projectExtensionsRouter,
  projectSubmissionsRouter,
  studentResultRouter,
  supervisorAssessmentRouter,
} from "./modules/workspace/workspace.dependencies.js";

export function createApp(): Express {
  const app = express();

  app.disable("x-powered-by");

  // Derives the client IP used by the F-64 login protection counters.
  app.set("trust proxy", env.TRUST_PROXY_HOPS);

  app.use(requestContextMiddleware);
  app.use(institutionTimezoneMiddleware);
  app.use(express.json({ limit: "1mb" }));

  app.use("/health", healthRouter);
  // The F-64/F-65 auth flows must stay reachable for unauthenticated and
  // PRE_MFA sessions, so they are mounted before — and exempted from — the
  // F-66 Policy Enforcement Point.
  //
  // The app-level MFA guard (M-3, FR-048) runs before the auth router: it
  // fail-closes every path the PEP does not gate (the exempt `/api/v1/auth`
  // prefix minus the PRE_MFA allowlist, and anything outside `/api/v1`),
  // while the PEP keeps owning session + MFA for the enforced prefix.
  app.use(mfaRouteGuard);
  app.use("/api/v1/auth", authRouter);
  app.use(policyEnforcementPoint);
  // F-01/F-02 platform administration is mounted *after* the PEP so every
  // request has passed the platform-admin + MFA gates (D1). Both routers share
  // the prefix; Express falls through from the platform router to billing when
  // no institution route matches.
  app.use("/api/v1/platform", platformRouter);
  app.use("/api/v1/platform", billingRouter);
  // F-03 institution billing (own tenant; controller requires IA role).
  app.use("/api/v1/institution", institutionBillingRouter);
  // F-09–F-13 institution structure + users (own tenant; controller requires IA
  // role, PEP enforces verified MFA + explicit route classification).
  app.use("/api/v1/institution", institutionRouter);
  // Slice 4 coordinator + project surfaces (Modules C/D). Step 0 mounts the
  // routers with no endpoints yet: the PEP already enforces coordinator
  // appointment binding, verified MFA and confidential classification
  // (IA/PA denied) on these prefixes; Steps 1–6 add the routes.
  app.use("/api/v1/coordinator", coordinatorRouter);
  // Slice 5 Step 6 (F-42): coordinator extension queue + decision.
  app.use("/api/v1/coordinator", coordinatorExtensionsRouter);
  // Slice 5 Step 7 (F-44): coordinator late-penalty policy + override.
  app.use("/api/v1/coordinator", coordinatorLatePenaltiesRouter);
  // Slice 6 Step 0 (F-51): coordinator assessment structure.
  app.use("/api/v1/coordinator", coordinatorAssessmentStructureRouter);
  app.use("/api/v1/projects", projectsRouter);
  // Slice 5 Step 3 (F-32/F-35/F-43): formal submissions + version
  // history under the same prefix (PEP-confidential milestones path).
  app.use("/api/v1/projects", projectSubmissionsRouter);
  // Slice 5 Step 6 (F-42): deadline extension requests + recommendation.
  app.use("/api/v1/projects", projectExtensionsRouter);
  // Slice 5 Step 2 (F-28/F-31): supervisor dashboard, PEP-confidential.
  app.use("/api/v1/supervisor", supervisorRouter);
  // Slice 6 Step 5 (F-56/F-39): supervisor per-student performance
  // assessment, same PEP-confidential prefix, ACTIVE-history only.
  app.use("/api/v1/supervisor", supervisorAssessmentRouter);
  // Slice 5 Step 0 (F-76–F-78): authorised document download only.
  // PEP-confidential (IA/PA denied, BR-25); the service re-checks
  // per-project relationship on every request (F-77, decision 5/6).
  app.use("/api/v1/documents", documentsRouter);
  // Slice 5 Step 5 (F-37): shared group documents, PEP-confidential.
  app.use("/api/v1/groups", groupSharedDocumentsRouter);
  // Slice 6 Steps 3–4 (F-50, F-52–F-55): examiner assigned
  // projects + package + own assessment draft/submit,
  // PEP-confidential prefix (IA/PA denied), ACTIVE-appointment only.
  app.use("/api/v1/examiner", examinerMaterialRouter);
  // Slice 6 Step 7 (F-61/F-62): student own published breakdown +
  // completion status, PEP-confidential prefix (IA/PA denied).
  app.use("/api/v1/student", studentResultRouter);

  app.use(errorHandler);

  return app;
}
