import { institutionDependencies } from "./deps.js";
import { createInstitutionController } from "./institution.controller.js";
import { createInstitutionRouter } from "./institution.routes.js";
import { InstitutionService } from "./institution.service.js";

/**
 * Production wiring for the F-09–F-12 institution module, mirroring the
 * billing module's composition root.
 */
export const institutionService = new InstitutionService({
  dependencies: institutionDependencies,
});

const institutionController = createInstitutionController({
  institutionService,
});

export const institutionRouter = createInstitutionRouter(institutionController);
