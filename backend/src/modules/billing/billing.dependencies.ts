import { createBillingController } from "./billing.controller.js";
import { createBillingRouter } from "./billing.routes.js";
import { billingDependencies } from "./deps.js";
import { SubscriptionPlanService } from "./subscription-plan.service.js";

/**
 * Production wiring for the F-02 billing module. The service is constructed
 * over the shared dependency bundle (Prisma, tenant/institution transaction
 * helpers, audit writer) and the controller over the service.
 */
export const subscriptionPlanService = new SubscriptionPlanService({
  dependencies: billingDependencies,
});

const billingController = createBillingController({ subscriptionPlanService });

export const billingRouter = createBillingRouter(billingController);
