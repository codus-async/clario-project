import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import type { BillingController } from "./billing.controller.js";
import {
  createSubscriptionPlanBodySchema,
  planIdParamsSchema,
  updateSubscriptionPlanBodySchema,
} from "./schemas/subscription-plan.schemas.js";
import {
  assignSubscriptionBodySchema,
  changeSubscriptionStatusBodySchema,
  graceOverrideBodySchema,
  institutionIdParamsSchema,
  listSubscriptionsQuerySchema,
  selectPlanBodySchema,
  subscriptionIdParamsSchema,
  updateBillingProfileBodySchema,
  updateGracePeriodSettingsBodySchema,
} from "./schemas/subscription.schemas.js";

/**
 * F-02 plan + F-03/F-04 subscription routes (REST §3 Module A). Mounted
 * after the F-66 PEP, which has enforced `PLATFORM_ADMIN` + verified MFA
 * for `/platform/*` paths. No DELETE route anywhere: plans retire by
 * archive (FR-009), subscriptions by status transition.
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

  // F-03 subscriptions (FR-010) + manual assignment/transitions until F-67.
  router.get(
    "/subscriptions",
    createQueryValidator(listSubscriptionsQuerySchema),
    controller.listSubscriptions,
  );

  router.post(
    "/institutions/:institution_id/subscription",
    createParamsValidator(institutionIdParamsSchema),
    createBodyValidator(assignSubscriptionBodySchema),
    controller.assignSubscription,
  );

  router.post(
    "/subscriptions/:subscription_id/status",
    createParamsValidator(subscriptionIdParamsSchema),
    createBodyValidator(changeSubscriptionStatusBodySchema),
    controller.changeSubscriptionStatus,
  );

  router.put(
    "/subscriptions/:subscription_id/billing-profile",
    createParamsValidator(subscriptionIdParamsSchema),
    createBodyValidator(updateBillingProfileBodySchema),
    controller.updatePlatformBillingProfile,
  );

  // F-04 grace-period configuration (FR-015, FR-017).
  router.get("/settings/grace-period", controller.getGracePeriodSettings);

  router.put(
    "/settings/grace-period",
    createBodyValidator(updateGracePeriodSettingsBodySchema),
    controller.updateGracePeriodSettings,
  );

  router.put(
    "/subscriptions/:subscription_id/grace-override",
    createParamsValidator(subscriptionIdParamsSchema),
    createBodyValidator(graceOverrideBodySchema),
    controller.setGraceOverride,
  );

  return router;
}

/**
 * F-03 institution billing routes (REST §4.2), mounted at
 * `/api/v1/institution`. The PEP enforces session/MFA/tenant/subscription
 * gates (billing paths stay reachable while expired, FR-244); the
 * controller additionally requires the INSTITUTIONAL_ADMIN role and always
 * addresses the session's own tenant (BR-01, AC-F03-03).
 */
export function createInstitutionBillingRouter(
  controller: BillingController,
): Router {
  const router: Router = Router();

  router.get("/billing/subscription", controller.getInstitutionBilling);

  router.put(
    "/billing/profile",
    createBodyValidator(updateBillingProfileBodySchema),
    controller.updateInstitutionBillingProfile,
  );

  router.post(
    "/billing/subscription/select-plan",
    createBodyValidator(selectPlanBodySchema),
    controller.selectPlan,
  );

  return router;
}
