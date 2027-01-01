import { institutionDependencies } from "./deps.js";
import { createInstitutionController } from "./institution.controller.js";
import { createInstitutionRouter } from "./institution.routes.js";
import { InstitutionService } from "./institution.service.js";
import { InstitutionUserService } from "./institution-user.service.js";

/**
 * Production wiring for the F-09–F-13 institution module, mirroring the
 * billing module's composition root.
 */
export const institutionService = new InstitutionService({
  dependencies: institutionDependencies,
});

export const institutionUserService = new InstitutionUserService({
  dependencies: institutionDependencies,
});

const institutionController = createInstitutionController({
  institutionService,
  institutionUserService,
});

export const institutionRouter = createInstitutionRouter(institutionController);
