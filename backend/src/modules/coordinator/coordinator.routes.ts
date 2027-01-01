import { Router } from "express";

/**
 * Slice 4 route surfaces (REST Modules C/D), mounted after the F-66 PEP:
 *
 * - `/api/v1/coordinator` — coordinator cohort/allocation/supervision
 *   routes (Steps 1–3, 5–6). PEP gate 4 requires the appointment header
 *   bound to the session scope (BR-03), gate 3 enforces verified MFA, and
 *   the whole prefix is classified confidential so IA/PA contexts are
 *   denied before any handler (F-18, BR-25). Controllers additionally
 *   assert the PROJECT_COORDINATOR role via `requireCoordinatorActor` and
 *   re-load scope in-transaction via `loadCoordinatorScope`.
 * - `/api/v1/projects` — student/supervisor project routes (topic
 *   proposals in Step 4). Topic-proposal subroutes are classified
 *   confidential; every handler resolves per-project access via
 *   `loadProjectAccess` (SEC-11/SEC-12). Serializers on any
 *   metadata-shaped route must never expose `approved_topic_title`, topic
 *   status or other academic content (the `/projects` prefix is
 *   non-confidential metadata in the PEP, FR-230).
 *
 * Step 0 registers no endpoints: unknown paths keep the existing 404
 * behaviour, and PEP denials on these prefixes are the wiring proof.
 * Steps 1–6 add their routes to these routers.
 */
export function createCoordinatorRouter(): Router {
  const router: Router = Router();
  return router;
}

export function createProjectsRouter(): Router {
  const router: Router = Router();
  return router;
}
