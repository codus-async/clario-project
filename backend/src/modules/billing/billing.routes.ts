import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
} from "../../middleware/request-validation.js";
import type { BillingController } from "./billing.controller.js";
import {
  createSubscriptionPlanBodySchema,
  planIdParamsSchema,
  updateSubscriptionPlanBodySchema,
} from "./schemas/subscription-plan.schemas.js";

/**
 * F-02 subscription-plan routes (REST §3 Module A). The router is mounted after
 * the F-66 Policy Enforcement Point, which has already enforced
 * `active_role = PLATFORM_ADMIN` and a verified MFA session. Bodies and path
 * parameters are validated with the module's strict Zod schemas before the
 * controller runs.
 *
 * There is intentionally no DELETE route: retirement is
 * `PATCH ... { "status": "ARCHIVED" }` (FR-009).
 */
export function createBillingRouter(controller: BillingController): Router {
  const router: Router = Router();

  router.get("/subscription-plans", controller.listPlans);

  router.post(
    "/subscription-plans",
    createBodyValidator(createSubscriptionPlanBodySchema),
    controller.createPlan,
  );

  router.patch(
    "/subscription-plans/:plan_id",
    createParamsValidator(planIdParamsSchema),
    createBodyValidator(updateSubscriptionPlanBodySchema),
    controller.updatePlan,
  );

  return router;
}
