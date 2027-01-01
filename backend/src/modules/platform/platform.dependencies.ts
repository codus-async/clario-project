import { platformDependencies } from "./deps.js";
import { InstitutionService } from "./institution.service.js";
import { PlatformAdminService } from "./platform-admin.service.js";
import { createPlatformController } from "./platform.controller.js";
import { createPlatformRouter } from "./platform.routes.js";

/**
 * Production wiring for the platform module (F-01 institutions, F-05
 * platform admins). The services are constructed over the shared dependency
 * bundle (Prisma, tenant transaction helper, audit writer, outbox cipher,
 * session store) and the controller over the services.
 */
export const institutionService = new InstitutionService({
  dependencies: platformDependencies,
});

export const platformAdminService = new PlatformAdminService({
  dependencies: platformDependencies,
});

const platformController = createPlatformController({
  institutionService,
  platformAdminService,
});

export const platformRouter = createPlatformRouter(platformController);
