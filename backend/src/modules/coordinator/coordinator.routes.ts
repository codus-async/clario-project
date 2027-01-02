import { BULK_COHORT_IMPORT_MAX_FILE_BYTES } from "@clario/shared-contracts";
import { Router } from "express";

import {
  createBodyValidator,
  createParamsValidator,
  createQueryValidator,
} from "../../middleware/request-validation.js";
import { createCsvUploadMiddleware } from "../../infrastructure/csv-import/csv-upload.js";
import type { CoordinatorController } from "./coordinator.controller.js";
import {
  addGroupMemberBodySchema,
  allocateIndividualBodySchema,
  createGroupBodySchema,
  groupIdParamsSchema,
  groupMemberParamsSchema,
  listGroupsQuerySchema,
  projectIdParamsSchema,
  removeGroupMemberBodySchema,
  transferGroupMemberBodySchema,
  updateGroupSubmitterBodySchema,
} from "./schemas/allocation-groups.schemas.js";
import {
  listCoordinatorTopicProposalsQuerySchema,
  listTopicProposalsQuerySchema,
  submitTopicProposalBodySchema,
  topicAlternativeResponseBodySchema,
  topicDecisionBodySchema,
  topicProposalParamsSchema,
} from "./schemas/topic-proposals.schemas.js";
import {
  assignSupervisorBodySchema,
  listCoordinatorSupervisorsQuerySchema,
  reassignSupervisorBodySchema,
} from "./schemas/supervisor-assignment.schemas.js";
import {
  createMilestoneBodySchema,
  milestoneIdParamsSchema,
  reorderMilestonesBodySchema,
  updateMilestoneBodySchema,
  updateProgrammeGuidelinesBodySchema,
} from "./schemas/milestones.schemas.js";
import {
  approveResultsBodySchema,
  publishResultsBodySchema,
} from "./schemas/results-publication.schemas.js";
import {
  assessmentMonitoringQuerySchema,
  assessmentReminderBodySchema,
  consolidateProjectBodySchema,
} from "./schemas/assessment-monitoring.schemas.js";
import {
  coordinatorProgressMonitoringQuerySchema,
  listSupervisorDashboardProjectsQuerySchema,
} from "./schemas/workspace-progress.schemas.js";
import {
  bulkImportCohortStudentsQuerySchema,
  cohortStudentIdParamsSchema,
  listCohortStudentsQuerySchema,
  registerCohortStudentBodySchema,
  removeCohortStudentBodySchema,
  updateCohortStudentBodySchema,
} from "./schemas/cohort-students.schemas.js";
import {
  createDefenceScheduleBodySchema,
  defenceScheduleIdParamsSchema,
  updateDefenceScheduleBodySchema,
} from "./schemas/defence-schedule.schemas.js";
import {
  appointExaminersBodySchema,
  assignExaminerBodySchema,
  createExaminationPanelBodySchema,
  projectExaminerParamsSchema,
  removeExaminerBodySchema,
} from "./schemas/examiner-appointment.schemas.js";

/**
 * Slice 4 route surfaces (REST Modules C/D), mounted after the F-66 PEP:
 *
 * - `/api/v1/coordinator` — coordinator cohort/allocation/supervision
 *   routes (Steps 1–3, 5–6). PEP gate 4 requires the appointment header
 *   bound to the session scope (BR-03), gate 3 enforces verified MFA, and
 *   the whole prefix is classified confidential so IA/PA contexts are
 *   denied before any handler (F-18, BR-25). Controllers additionally
 *   assert the PROJECT_COORDINATOR role via `requireCoordinatorActor` and
 *   re-load scope in-transaction via `loadCoordinatorScope`.
 * - `/api/v1/projects` — student/supervisor project routes (topic
 *   proposals in Step 4). Topic-proposal subroutes are classified
 *   confidential; every handler resolves per-project access via
 *   `loadProjectAccess` (SEC-11/SEC-12). Serializers on any
 *   metadata-shaped route must never expose `approved_topic_title`, topic
 *   status or other academic content (the `/projects` prefix is
 *   non-confidential metadata in the PEP, FR-230).
 *
 * Step 1 (F-19) registers the cohort routes; Step 2 adds the bulk cohort
 * CSV import under the same prefix (confidential classification already
 * covers it); Step 3 adds allocation/groups/submitter/membership routes
 * plus the per-project group roster on the projects router
 * (`GET /projects/{project_id}/group`, FR-076, classified confidential);
 * supervisor assignment/reassignment (Steps 5–6) add theirs here.
 * Membership-adjustment endpoints are documented REST deviations
 * (FR-077/OD-01 specifies no endpoint). Step 4 adds topic proposals
 * (F-20): submit/history/decision/alternative-response on the projects
 * router (PEP-confidential, per-project relationship authorization,
 * BR-08 submitter authority, BR-26 supervisor-only decisions) plus the
 * coordinator monitoring list. Step 5 adds supervisor assignment
 * (F-24): `GET /coordinator/supervisors` selector with F-25-lite
 * workload counts and `POST /coordinator/projects/assign-supervisor`
 * (single + bulk, all-or-nothing) — both under the confidential
 * coordinator prefix, so IA/PA are denied before any handler. Step 6
 * adds `POST /coordinator/projects/{project_id}/reassign-supervisor`
 * (F-27) under the same confidential prefix. Unknown paths keep the existing 404
 * behaviour.
 */
export function createCoordinatorRouter(
  controller: CoordinatorController,
): Router {
  const router: Router = Router();

  router.get(
    "/students",
    createQueryValidator(listCohortStudentsQuerySchema),
    controller.listStudents,
  );
  router.post(
    "/students",
    createBodyValidator(registerCohortStudentBodySchema),
    controller.registerStudent,
  );
  router.post(
    "/students/bulk-import",
    createQueryValidator(bulkImportCohortStudentsQuerySchema),
    createCsvUploadMiddleware(BULK_COHORT_IMPORT_MAX_FILE_BYTES),
    controller.bulkImportStudents,
  );
  router.patch(
    "/students/:registration_id",
    createParamsValidator(cohortStudentIdParamsSchema),
    createBodyValidator(updateCohortStudentBodySchema),
    controller.updateStudent,
  );
  router.post(
    "/students/:registration_id/remove",
    createParamsValidator(cohortStudentIdParamsSchema),
    createBodyValidator(removeCohortStudentBodySchema),
    controller.removeStudent,
  );

  router.post(
    "/allocations/individual",
    createBodyValidator(allocateIndividualBodySchema),
    controller.allocateIndividual,
  );
  router.get(
    "/groups",
    createQueryValidator(listGroupsQuerySchema),
    controller.listGroups,
  );
  router.post(
    "/groups",
    createBodyValidator(createGroupBodySchema),
    controller.createGroup,
  );
  router.get(
    "/groups/:group_id",
    createParamsValidator(groupIdParamsSchema),
    controller.getGroup,
  );
  router.put(
    "/groups/:group_id/submitter",
    createParamsValidator(groupIdParamsSchema),
    createBodyValidator(updateGroupSubmitterBodySchema),
    controller.updateGroupSubmitter,
  );
  router.post(
    "/groups/:group_id/members",
    createParamsValidator(groupIdParamsSchema),
    createBodyValidator(addGroupMemberBodySchema),
    controller.addGroupMember,
  );
  router.post(
    "/groups/:group_id/members/:registration_id/remove",
    createParamsValidator(groupMemberParamsSchema),
    createBodyValidator(removeGroupMemberBodySchema),
    controller.removeGroupMember,
  );
  router.get(
    "/topic-proposals",
    createQueryValidator(listCoordinatorTopicProposalsQuerySchema),
    controller.listCoordinatorTopicProposals,
  );
  router.get(
    "/supervisors",
    createQueryValidator(listCoordinatorSupervisorsQuerySchema),
    controller.listSupervisors,
  );
  router.post(
    "/projects/assign-supervisor",
    createBodyValidator(assignSupervisorBodySchema),
    controller.assignSupervisor,
  );
  router.post(
    "/projects/:project_id/reassign-supervisor",
    createParamsValidator(projectIdParamsSchema),
    createBodyValidator(reassignSupervisorBodySchema),
    controller.reassignSupervisor,
  );
  // Slice 6 Step 1 (F-46–F-48): panels + examiner appointment under
  // the confidential coordinator prefix (IA/PA denied, BR-16/SEC-13).
  router.post(
    "/examination-panels",
    createBodyValidator(createExaminationPanelBodySchema),
    controller.createExaminationPanel,
  );
  router.get("/examination-panels", controller.listExaminationPanels);
  router.post(
    "/projects/assign-examiner",
    createBodyValidator(assignExaminerBodySchema),
    controller.assignExaminer,
  );
  router.post(
    "/projects/:project_id/examiners",
    createParamsValidator(projectIdParamsSchema),
    createBodyValidator(appointExaminersBodySchema),
    controller.appointExaminers,
  );
  router.get(
    "/projects/:project_id/examiners",
    createParamsValidator(projectIdParamsSchema),
    controller.listProjectExaminers,
  );
  router.delete(
    "/projects/:project_id/examiners/:appointment_id",
    createParamsValidator(projectExaminerParamsSchema),
    createBodyValidator(removeExaminerBodySchema),
    controller.removeExaminer,
  );
  // Slice 6 Step 2 (F-49): defence scheduling under the confidential
  // coordinator prefix (IA/PA denied, FR-165–FR-168).
  router.post(
    "/defence-schedules",
    createBodyValidator(createDefenceScheduleBodySchema),
    controller.createDefenceSchedule,
  );
  router.get("/defence-schedules", controller.listDefenceSchedules);
  router.get(
    "/defence-schedules/:schedule_id",
    createParamsValidator(defenceScheduleIdParamsSchema),
    controller.getDefenceSchedule,
  );
  router.patch(
    "/defence-schedules/:schedule_id",
    createParamsValidator(defenceScheduleIdParamsSchema),
    createBodyValidator(updateDefenceScheduleBodySchema),
    controller.updateDefenceSchedule,
  );
  router.delete(
    "/defence-schedules/:schedule_id",
    createParamsValidator(defenceScheduleIdParamsSchema),
    controller.deleteDefenceSchedule,
  );
  router.post(
    "/defence-schedules/:schedule_id/complete",
    createParamsValidator(defenceScheduleIdParamsSchema),
    controller.completeDefenceSchedule,
  );
  // Slice 6 Step 6 (F-57/F-58): monitoring, consolidated sheet,
  // consolidation refresh and assessment reminders under the
  // confidential coordinator prefix (IA/PA denied, scores
  // coordinator-only).
  router.get(
    "/assessments/monitoring",
    createQueryValidator(assessmentMonitoringQuerySchema),
    controller.assessmentMonitoring,
  );
  router.get(
    "/projects/:project_id/consolidated-sheet",
    createParamsValidator(projectIdParamsSchema),
    controller.consolidatedSheet,
  );
  router.post(
    "/projects/:project_id/consolidate",
    createParamsValidator(projectIdParamsSchema),
    createBodyValidator(consolidateProjectBodySchema),
    controller.consolidateProject,
  );
  router.post(
    "/projects/:project_id/assessments/reminder",
    createParamsValidator(projectIdParamsSchema),
    createBodyValidator(assessmentReminderBodySchema),
    controller.assessmentReminder,
  );
  // Slice 6 Step 7 (F-59/F-60): bulk approval/publication under
  // the confidential coordinator prefix (IA/PA denied).
  router.post(
    "/projects/approve-results",
    createBodyValidator(approveResultsBodySchema),
    controller.approveResults,
  );
  router.post(
    "/projects/publish-results",
    createBodyValidator(publishResultsBodySchema),
    controller.publishResults,
  );
  router.get(
    "/progress-monitoring",
    createQueryValidator(coordinatorProgressMonitoringQuerySchema),
    controller.coordinatorProgressMonitoring,
  );
  router.get("/milestones", controller.listMilestones);
  router.post(
    "/milestones",
    createBodyValidator(createMilestoneBodySchema),
    controller.createMilestone,
  );
  router.put(
    "/milestones/order",
    createBodyValidator(reorderMilestonesBodySchema),
    controller.reorderMilestones,
  );
  router.patch(
    "/milestones/:milestone_id",
    createParamsValidator(milestoneIdParamsSchema),
    createBodyValidator(updateMilestoneBodySchema),
    controller.updateMilestone,
  );
  router.delete(
    "/milestones/:milestone_id",
    createParamsValidator(milestoneIdParamsSchema),
    controller.deleteMilestone,
  );
  router.put(
    "/programme-guidelines",
    createBodyValidator(updateProgrammeGuidelinesBodySchema),
    controller.updateProgrammeGuidelines,
  );
  router.post(
    "/groups/:group_id/members/:registration_id/transfer",
    createParamsValidator(groupMemberParamsSchema),
    createBodyValidator(transferGroupMemberBodySchema),
    controller.transferGroupMember,
  );

  return router;
}

export function createProjectsRouter(
  controller: CoordinatorController,
): Router {
  const router: Router = Router();

  router.get(
    "/:project_id/workspace",
    createParamsValidator(projectIdParamsSchema),
    controller.getProjectWorkspace,
  );
  router.get(
    "/:project_id/group",
    createParamsValidator(projectIdParamsSchema),
    controller.getProjectGroup,
  );
  router.post(
    "/:project_id/topic-proposals",
    createParamsValidator(projectIdParamsSchema),
    createBodyValidator(submitTopicProposalBodySchema),
    controller.submitTopicProposal,
  );
  router.get(
    "/:project_id/topic-proposals",
    createParamsValidator(projectIdParamsSchema),
    createQueryValidator(listTopicProposalsQuerySchema),
    controller.listTopicProposals,
  );
  router.post(
    "/:project_id/topic-proposals/:proposal_id/decision",
    createParamsValidator(topicProposalParamsSchema),
    createBodyValidator(topicDecisionBodySchema),
    controller.decideTopicProposal,
  );
  router.post(
    "/:project_id/topic-proposals/:proposal_id/alternative-response",
    createParamsValidator(topicProposalParamsSchema),
    createBodyValidator(topicAlternativeResponseBodySchema),
    controller.respondTopicAlternative,
  );

  return router;
}

/**
 * `GET /api/v1/supervisor/dashboard/projects` (F-28/F-31): mounted at
 * `/api/v1/supervisor` after the PEP (confidential prefix, IA/PA
 * denied); the service lists ACTIVE-history assignments only (SEC-12).
 */
export function createSupervisorRouter(
  controller: CoordinatorController,
): Router {
  const router: Router = Router();
  router.get(
    "/dashboard/projects",
    createQueryValidator(listSupervisorDashboardProjectsQuerySchema),
    controller.listSupervisorDashboardProjects,
  );
  return router;
}
