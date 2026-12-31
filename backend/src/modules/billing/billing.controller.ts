import type { Request, RequestHandler } from "express";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  getValidatedBody,
  getValidatedParams,
} from "../../middleware/request-validation.js";
import type {
  CreateSubscriptionPlanBody,
  PlanIdParams,
  UpdateSubscriptionPlanBody,
} from "./schemas/subscription-plan.schemas.js";
import type { SubscriptionPlanService } from "./subscription-plan.service.js";
import type { BillingActor } from "./subscription-plan.types.js";

/**
 * Normalises the Express client IP into a value the `audit_logs.actor_ip INET`
 * column accepts, or `null` when the transport did not expose one. A
 * comma-separated `X-Forwarded-For` chain keeps its first (client) hop.
 */
function normalizeActorIp(ip: string | undefined): string | null {
  if (ip === undefined) {
    return null;
  }
  const first = ip.split(",")[0]?.trim();
  if (first === undefined || first.length === 0) {
    return null;
  }
  return first;
}

export interface BillingControllerDeps {
  subscriptionPlanService: SubscriptionPlanService;
}

export interface BillingController {
  createPlan: RequestHandler;
  listPlans: RequestHandler;
  updatePlan: RequestHandler;
}

function requireRequestScope(req: Request): {
  context: NonNullable<Request["tenantContext"]>;
  auth: NonNullable<Request["authContext"]>;
} {
  const context = req.tenantContext;
  const auth = req.authContext;
  if (context === undefined || auth === undefined) {
    throw new AppError(
      ERROR_CODES.UNAUTHORIZED_SESSION,
      "The request reached a billing handler without a policy enforcement context.",
    );
  }
  return { context, auth };
}

function actorFrom(
  req: Request,
  auth: NonNullable<Request["authContext"]>,
): BillingActor {
  return {
    userId: auth.userId,
    activeRole: auth.activeRole,
    ip: normalizeActorIp(req.ip),
  };
}

export function createBillingController(
  deps: BillingControllerDeps,
): BillingController {
  const createPlan: RequestHandler = async (req, res) => {
    const body = getValidatedBody<CreateSubscriptionPlanBody>(req);
    const { context, auth } = requireRequestScope(req);

    const plan = await deps.subscriptionPlanService.createPlan({
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(201).json(plan);
  };

  const listPlans: RequestHandler = async (_req, res) => {
    const plans = await deps.subscriptionPlanService.listPlans();
    res.status(200).json(plans);
  };

  const updatePlan: RequestHandler = async (req, res) => {
    const { plan_id } = getValidatedParams<PlanIdParams>(req);
    const body = getValidatedBody<UpdateSubscriptionPlanBody>(req);
    const { context, auth } = requireRequestScope(req);

    const plan = await deps.subscriptionPlanService.updatePlan({
      planId: plan_id,
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(200).json(plan);
  };

  return { createPlan, listPlans, updatePlan };
}
