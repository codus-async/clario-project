import type { Request, RequestHandler } from "express";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import { RoleCode } from "@clario/shared-contracts";
import type {
  CreateSubscriptionPlanBody,
  PlanIdParams,
  UpdateSubscriptionPlanBody,
} from "./schemas/subscription-plan.schemas.js";
import type { SubscriptionPlanService } from "./subscription-plan.service.js";
import type { SubscriptionService } from "./subscription.service.js";
import type {
  AssignSubscriptionBody,
  ChangeSubscriptionStatusBody,
  GraceOverrideBody,
  InstitutionIdParams,
  ListSubscriptionsQuery,
  SelectPlanBody,
  SubscriptionIdParams,
  UpdateBillingProfileBody,
  UpdateGracePeriodSettingsBody,
} from "./schemas/subscription.schemas.js";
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
  subscriptionService: SubscriptionService;
}

export interface BillingController {
  createPlan: RequestHandler;
  listPlans: RequestHandler;
  updatePlan: RequestHandler;
  // F-03/F-04 platform surfaces
  listSubscriptions: RequestHandler;
  assignSubscription: RequestHandler;
  changeSubscriptionStatus: RequestHandler;
  updatePlatformBillingProfile: RequestHandler;
  getGracePeriodSettings: RequestHandler;
  updateGracePeriodSettings: RequestHandler;
  setGraceOverride: RequestHandler;
  // F-03 institution surfaces (own tenant, INSTITUTIONAL_ADMIN)
  getInstitutionBilling: RequestHandler;
  updateInstitutionBillingProfile: RequestHandler;
  selectPlan: RequestHandler;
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


  const listSubscriptions: RequestHandler = async (req, res) => {
    const query = getValidatedQuery<ListSubscriptionsQuery>(req);
    res.status(200).json(await deps.subscriptionService.listSubscriptions({ query }));
  };

  const assignSubscription: RequestHandler = async (req, res) => {
    const { institution_id } = getValidatedParams<InstitutionIdParams>(req);
    const body = getValidatedBody<AssignSubscriptionBody>(req);
    const { auth } = requireRequestScope(req);
    const result = await deps.subscriptionService.assignSubscription({
      institutionId: institution_id,
      body,
      actor: actorFrom(req, auth),
    });
    res.status(201).json(result);
  };

  const changeSubscriptionStatus: RequestHandler = async (req, res) => {
    const { subscription_id } = getValidatedParams<SubscriptionIdParams>(req);
    const body = getValidatedBody<ChangeSubscriptionStatusBody>(req);
    const { auth } = requireRequestScope(req);
    const result = await deps.subscriptionService.changeSubscriptionStatus({
      subscriptionId: subscription_id,
      body,
      actor: actorFrom(req, auth),
    });
    res.status(200).json(result);
  };

  const updatePlatformBillingProfile: RequestHandler = async (req, res) => {
    const { subscription_id } = getValidatedParams<SubscriptionIdParams>(req);
    const body = getValidatedBody<UpdateBillingProfileBody>(req);
    const { auth } = requireRequestScope(req);
    const result = await deps.subscriptionService.updateBillingProfile({
      subscriptionId: subscription_id,
      body,
      actor: actorFrom(req, auth),
    });
    res.status(200).json(result);
  };

  const getGracePeriodSettings: RequestHandler = async (_req, res) => {
    res.status(200).json(await deps.subscriptionService.getGracePeriodSettings());
  };

  const updateGracePeriodSettings: RequestHandler = async (req, res) => {
    const body = getValidatedBody<UpdateGracePeriodSettingsBody>(req);
    const { context, auth } = requireRequestScope(req);
    const result = await deps.subscriptionService.updateGracePeriodSettings({
      body,
      actor: actorFrom(req, auth),
      tenantContext: context,
    });
    res.status(200).json(result);
  };

  const setGraceOverride: RequestHandler = async (req, res) => {
    const { subscription_id } = getValidatedParams<SubscriptionIdParams>(req);
    const body = getValidatedBody<GraceOverrideBody>(req);
    const { auth } = requireRequestScope(req);
    const result = await deps.subscriptionService.setGraceOverride({
      subscriptionId: subscription_id,
      body,
      actor: actorFrom(req, auth),
    });
    res.status(200).json(result);
  };

  // Institution billing is INSTITUTIONAL_ADMIN-only (F-03 §F); the tenant is
  // always the session's own institution (BR-01, AC-F03-03) — no path or
  // body field can address another tenant.
  function requireInstitutionalAdmin(req: Request): {
    institutionId: string;
    auth: NonNullable<Request["authContext"]>;
  } {
    const { auth } = requireRequestScope(req);
    if (
      auth.activeRole !== RoleCode.INSTITUTIONAL_ADMIN ||
      auth.institutionId === null
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Institution billing routes require an active INSTITUTIONAL_ADMIN role (F-03).",
      );
    }
    return { institutionId: auth.institutionId, auth };
  }

  const getInstitutionBilling: RequestHandler = async (req, res) => {
    const { institutionId } = requireInstitutionalAdmin(req);
    const result = await deps.subscriptionService.getInstitutionBilling({
      institutionId,
    });
    res.status(200).json(result);
  };

  const updateInstitutionBillingProfile: RequestHandler = async (req, res) => {
    const { institutionId, auth } = requireInstitutionalAdmin(req);
    const body = getValidatedBody<UpdateBillingProfileBody>(req);
    const result = await deps.subscriptionService.updateBillingProfile({
      institutionId,
      body,
      actor: actorFrom(req, auth),
    });
    res.status(200).json(result);
  };

  const selectPlan: RequestHandler = async (req, res) => {
    const { institutionId, auth } = requireInstitutionalAdmin(req);
    const body = getValidatedBody<SelectPlanBody>(req);
    const result = await deps.subscriptionService.selectPlan({
      institutionId,
      body,
      actor: actorFrom(req, auth),
    });
    res.status(201).json(result);
  };

  return {
    createPlan,
    listPlans,
    updatePlan,
    listSubscriptions,
    assignSubscription,
    changeSubscriptionStatus,
    updatePlatformBillingProfile,
    getGracePeriodSettings,
    updateGracePeriodSettings,
    setGraceOverride,
    getInstitutionBilling,
    updateInstitutionBillingProfile,
    selectPlan,
  };
}
