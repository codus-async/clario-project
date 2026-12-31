import { platformDependencies } from "./deps.js";
import { InstitutionService } from "./institution.service.js";
import { createPlatformController } from "./platform.controller.js";
import { createPlatformRouter } from "./platform.routes.js";

/**
 * Production wiring for the F-01 platform module. The service is constructed
 * over the shared dependency bundle (Prisma, tenant transaction helper, audit
 * writer, outbox cipher) and the controller over the service.
 */
export const institutionService = new InstitutionService({
  dependencies: platformDependencies,
});

const platformController = createPlatformController({ institutionService });

export const platformRouter = createPlatformRouter(platformController);
