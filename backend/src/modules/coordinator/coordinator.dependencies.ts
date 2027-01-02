import { AllocationGroupService } from "./allocation-group.service.js";
import { CohortStudentService } from "./cohort-student.service.js";
import { MilestoneService } from "./milestone.service.js";
import { SupervisorAssignmentService } from "./supervisor-assignment.service.js";
import { TopicProposalService } from "./topic-proposal.service.js";
import { WorkspaceProgressService } from "./workspace-progress.service.js";
import { ExaminerAppointmentService } from "./examiner-appointment.service.js";
import { DefenceScheduleService } from "./defence-schedule.service.js";
import { AssessmentMonitoringService } from "./assessment-monitoring.service.js";
import { ResultsPublicationService } from "./results-publication.service.js";
import { createCoordinatorController } from "./coordinator.controller.js";
import { coordinatorDependencies } from "./deps.js";
import {
  createCoordinatorRouter,
  createProjectsRouter,
  createSupervisorRouter,
} from "./coordinator.routes.js";

/**
 * Production wiring for the Slice 4 coordinator module, mirroring the
 * institution module's composition root. Step 1 (F-19) constructs the
 * cohort service, Step 3 the allocation/group service, Step 4 the
 * topic-proposal service, Step 5 the supervisor-assignment service;
 * Step 6 adds reassignment against the same dependencies.
 */
export { coordinatorDependencies };

export const cohortStudentService = new CohortStudentService({
  dependencies: coordinatorDependencies,
});

export const allocationGroupService = new AllocationGroupService({
  dependencies: coordinatorDependencies,
});

export const topicProposalService = new TopicProposalService({
  dependencies: coordinatorDependencies,
});

export const supervisorAssignmentService = new SupervisorAssignmentService({
  dependencies: coordinatorDependencies,
});

export const milestoneService = new MilestoneService({
  dependencies: coordinatorDependencies,
});

export const workspaceProgressService = new WorkspaceProgressService({
  dependencies: coordinatorDependencies,
});

export const examinerAppointmentService = new ExaminerAppointmentService({
  dependencies: coordinatorDependencies,
});

export const defenceScheduleService = new DefenceScheduleService({
  dependencies: coordinatorDependencies,
});

export const assessmentMonitoringService = new AssessmentMonitoringService({
  dependencies: coordinatorDependencies,
});

export const resultsPublicationService = new ResultsPublicationService({
  dependencies: coordinatorDependencies,
});

const coordinatorController = createCoordinatorController({
  cohortStudentService,
  allocationGroupService,
  topicProposalService,
  supervisorAssignmentService,
  milestoneService,
  workspaceProgressService,
  examinerAppointmentService,
  defenceScheduleService,
  assessmentMonitoringService,
  resultsPublicationService,
});

export const coordinatorRouter =
  createCoordinatorRouter(coordinatorController);
export const projectsRouter = createProjectsRouter(coordinatorController);
export const supervisorRouter = createSupervisorRouter(coordinatorController);
