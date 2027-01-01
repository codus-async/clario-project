import { coordinatorDependencies } from "./deps.js";
import {
  createCoordinatorRouter,
  createProjectsRouter,
} from "./coordinator.routes.js";

/**
 * Production wiring for the Slice 4 coordinator module. Step 0 mounts the
 * (still empty) coordinator and projects routers after the PEP; Steps 1–6
 * construct their services from `coordinatorDependencies` and pass their
 * controllers into the router factories, mirroring the institution
 * module's composition root.
 */
export { coordinatorDependencies };

export const coordinatorRouter = createCoordinatorRouter();
export const projectsRouter = createProjectsRouter();
