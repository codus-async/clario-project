import { createBillingController } from "./billing.controller.js";
import {
  createBillingRouter,
  createInstitutionBillingRouter,
} from "./billing.routes.js";
import { billingDependencies } from "./deps.js";
import { SubscriptionPlanService } from "./subscription-plan.service.js";
import { SubscriptionService } from "./subscription.service.js";

/**
 * Production wiring for the F-02/F-03/F-04 billing module. The service is constructed
 * over the shared dependency bundle (Prisma, tenant/institution transaction
 * helpers, audit writer) and the controller over the service.
 */
export const subscriptionPlanService = new SubscriptionPlanService({
  dependencies: billingDependencies,
});

export const subscriptionService = new SubscriptionService({
  dependencies: billingDependencies,
});

const billingController = createBillingController({
  subscriptionPlanService,
  subscriptionService,
});

export const billingRouter = createBillingRouter(billingController);
export const institutionBillingRouter =
  createInstitutionBillingRouter(billingController);
