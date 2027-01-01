import { AllocationGroupService } from "./allocation-group.service.js";
import { CohortStudentService } from "./cohort-student.service.js";
import { createCoordinatorController } from "./coordinator.controller.js";
import { coordinatorDependencies } from "./deps.js";
import {
  createCoordinatorRouter,
  createProjectsRouter,
} from "./coordinator.routes.js";

/**
 * Production wiring for the Slice 4 coordinator module, mirroring the
 * institution module's composition root. Step 1 (F-19) constructs the
 * cohort service, Step 3 the allocation/group service; Steps 4–6 add
 * theirs against the same dependencies.
 */
export { coordinatorDependencies };

export const cohortStudentService = new CohortStudentService({
  dependencies: coordinatorDependencies,
});

export const allocationGroupService = new AllocationGroupService({
  dependencies: coordinatorDependencies,
});

const coordinatorController = createCoordinatorController({
  cohortStudentService,
  allocationGroupService,
});

export const coordinatorRouter =
  createCoordinatorRouter(coordinatorController);
export const projectsRouter = createProjectsRouter(coordinatorController);
