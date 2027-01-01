import type { Request, RequestHandler } from "express";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import type { InstitutionService } from "./institution.service.js";
import type { PlatformAdminService } from "./platform-admin.service.js";
import type { PlatformActor } from "./platform.types.js";
import type {
  ChangeInstitutionStatusBody,
  CreateInstitutionBody,
  InitiateArchiveExportBody,
  InstitutionIdParams,
  ListInstitutionsQuery,
  UpdateInstitutionBody,
} from "./schemas/institution.schemas.js";
import type {
  InvitePlatformAdminBody,
  PlatformAdminIdParams,
} from "./schemas/platform-admin.schemas.js";

/**
 * Normalises the Express client IP into a value the `audit_logs.actor_ip INET`
 * column accepts, or `null` when the transport did not expose one. A
 * comma-separated `X-Forwarded-For` chain keeps its first (client) hop.
 */
export function normalizeActorIp(ip: string | undefined): string | null {
  if (ip === undefined) {
    return null;
  }
  const first = ip.split(",")[0]?.trim();
  if (first === undefined || first.length === 0) {
    return null;
  }
  return first;
}

export interface PlatformControllerDeps {
  institutionService: InstitutionService;
  platformAdminService: PlatformAdminService;
}

export interface PlatformController {
  createInstitution: RequestHandler;
  listInstitutions: RequestHandler;
  getInstitution: RequestHandler;
  updateInstitution: RequestHandler;
  changeInstitutionStatus: RequestHandler;
  initiateArchiveExport: RequestHandler;
  listPlatformAdmins: RequestHandler;
  invitePlatformAdmin: RequestHandler;
  deactivatePlatformAdmin: RequestHandler;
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
      "The request reached a platform handler without a policy enforcement context.",
    );
  }
  return { context, auth };
}

function actorFrom(
  req: Request,
  auth: NonNullable<Request["authContext"]>,
): PlatformActor {
  return {
    userId: auth.userId,
    activeRole: auth.activeRole,
    ip: normalizeActorIp(req.ip),
  };
}

export function createPlatformController(
  deps: PlatformControllerDeps,
): PlatformController {
  const createInstitution: RequestHandler = async (req, res) => {
    const body = getValidatedBody<CreateInstitutionBody>(req);
    const { context, auth } = requireRequestScope(req);

    const institution = await deps.institutionService.createInstitution({
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(201).json(institution);
  };

  const listInstitutions: RequestHandler = async (req, res) => {
    const query = getValidatedQuery<ListInstitutionsQuery>(req);
    const result = await deps.institutionService.listInstitutions({ query });
    res.status(200).json(result);
  };

  const getInstitution: RequestHandler = async (req, res) => {
    const { institution_id } = getValidatedParams<InstitutionIdParams>(req);
    const { context } = requireRequestScope(req);

    const result = await deps.institutionService.getInstitution({
      institutionId: institution_id,
      tenantContext: context,
    });

    res.status(200).json(result);
  };

  const updateInstitution: RequestHandler = async (req, res) => {
    const { institution_id } = getValidatedParams<InstitutionIdParams>(req);
    const body = getValidatedBody<UpdateInstitutionBody>(req);
    const { context, auth } = requireRequestScope(req);

    const result = await deps.institutionService.updateInstitution({
      institutionId: institution_id,
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(200).json(result);
  };

  const changeInstitutionStatus: RequestHandler = async (req, res) => {
    const { institution_id } = getValidatedParams<InstitutionIdParams>(req);
    const body = getValidatedBody<ChangeInstitutionStatusBody>(req);
    const { context, auth } = requireRequestScope(req);

    const result = await deps.institutionService.changeInstitutionStatus({
      institutionId: institution_id,
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(200).json(result);
  };

  const initiateArchiveExport: RequestHandler = async (req, res) => {
    const { institution_id } = getValidatedParams<InstitutionIdParams>(req);
    const body = getValidatedBody<InitiateArchiveExportBody>(req);
    const { context, auth } = requireRequestScope(req);

    const result = await deps.institutionService.initiateArchiveExport({
      institutionId: institution_id,
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(202).json(result);
  };

  const listPlatformAdmins: RequestHandler = async (req, res) => {
    requireRequestScope(req);
    const result = await deps.platformAdminService.listPlatformAdmins();
    res.status(200).json(result);
  };

  const invitePlatformAdmin: RequestHandler = async (req, res) => {
    const body = getValidatedBody<InvitePlatformAdminBody>(req);
    const { context, auth } = requireRequestScope(req);

    const admin = await deps.platformAdminService.invitePlatformAdmin({
      body,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(201).json(admin);
  };

  const deactivatePlatformAdmin: RequestHandler = async (req, res) => {
    const { user_id } = getValidatedParams<PlatformAdminIdParams>(req);
    const { context, auth } = requireRequestScope(req);

    const admin = await deps.platformAdminService.deactivatePlatformAdmin({
      userId: user_id,
      tenantContext: context,
      actor: actorFrom(req, auth),
    });

    res.status(200).json(admin);
  };

  return {
    createInstitution,
    listInstitutions,
    getInstitution,
    updateInstitution,
    changeInstitutionStatus,
    initiateArchiveExport,
    listPlatformAdmins,
    invitePlatformAdmin,
    deactivatePlatformAdmin,
  };
}
