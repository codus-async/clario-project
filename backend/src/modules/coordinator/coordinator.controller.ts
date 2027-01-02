import type { RequestHandler } from "express";

import { readCsvUploadText } from "../../infrastructure/csv-import/csv-upload.js";

import {
  getValidatedBody,
  getValidatedParams,
  getValidatedQuery,
} from "../../middleware/request-validation.js";
import { RoleCode } from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { AllocationGroupService } from "./allocation-group.service.js";
import type { CohortStudentService } from "./cohort-student.service.js";
import type { MilestoneService } from "./milestone.service.js";
import type { SupervisorAssignmentService } from "./supervisor-assignment.service.js";
import type { ExaminerAppointmentService } from "./examiner-appointment.service.js";
import type { DefenceScheduleService } from "./defence-schedule.service.js";
import type { AssessmentMonitoringService } from "./assessment-monitoring.service.js";
import type { ResultsPublicationService } from "./results-publication.service.js";
import type { TopicProposalService } from "./topic-proposal.service.js";
import type { WorkspaceProgressService } from "./workspace-progress.service.js";
import { requireCoordinatorActor } from "./coordinator-scope.js";
import type {
  AddGroupMemberBody,
  AllocateIndividualBody,
  CreateGroupBody,
  GroupIdParams,
  GroupMemberParams,
  ListGroupsQuery,
  ProjectIdParams,
  RemoveGroupMemberBody,
  TransferGroupMemberBody,
  UpdateGroupSubmitterBody,
} from "./schemas/allocation-groups.schemas.js";
import type {
  AssessmentMonitoringQuery,
  AssessmentReminderBody,
} from "./schemas/assessment-monitoring.schemas.js";
import type {
  ApproveResultsBody,
  PublishResultsBody,
} from "./schemas/results-publication.schemas.js";
import type {
  ListCoordinatorTopicProposalsQuery,
  ListTopicProposalsQuery,
  SubmitTopicProposalBody,
  TopicAlternativeResponseBody,
  TopicDecisionBody,
  TopicProposalParams,
} from "./schemas/topic-proposals.schemas.js";
import type {
  AssignSupervisorBody,
  ListCoordinatorSupervisorsQuery,
  ReassignSupervisorBody,
} from "./schemas/supervisor-assignment.schemas.js";
import type {
  AppointExaminersBody,
  AssignExaminerBody,
  CreateExaminationPanelBody,
  ProjectExaminerParams,
  RemoveExaminerBody,
} from "./schemas/examiner-appointment.schemas.js";
import type {
  CreateDefenceScheduleBody,
  DefenceScheduleIdParams,
  UpdateDefenceScheduleBody,
} from "./schemas/defence-schedule.schemas.js";
import type {
  CreateMilestoneBody,
  MilestoneIdParams,
  ReorderMilestonesBody,
  UpdateMilestoneBody,
  UpdateProgrammeGuidelinesBody,
} from "./schemas/milestones.schemas.js";
import type {
  CoordinatorProgressMonitoringQuery,
  ListSupervisorDashboardProjectsQuery,
} from "./schemas/workspace-progress.schemas.js";
import type {
  BulkImportCohortStudentsQuery,
  CohortStudentIdParams,
  ListCohortStudentsQuery,
  RegisterCohortStudentBody,
  UpdateCohortStudentBody,
} from "./schemas/cohort-students.schemas.js";

/**
 * Slice 4 coordinator controller (REST Module C). The PEP has already
 * enforced session + verified MFA + tenant + subscription + appointment
 * binding + confidentiality (IA/PA denied, F-18); `requireCoordinatorActor`
 * additionally asserts the PROJECT_COORDINATOR active role bound to one
 * appointment (BR-03), and services re-load that appointment
 * in-transaction. No handler accepts programme/session from path or body.
 */
export interface CoordinatorController {
  listStudents: RequestHandler;
  registerStudent: RequestHandler;
  bulkImportStudents: RequestHandler;
  updateStudent: RequestHandler;
  removeStudent: RequestHandler;
  allocateIndividual: RequestHandler;
  listGroups: RequestHandler;
  createGroup: RequestHandler;
  getGroup: RequestHandler;
  updateGroupSubmitter: RequestHandler;
  addGroupMember: RequestHandler;
  removeGroupMember: RequestHandler;
  transferGroupMember: RequestHandler;
  getProjectGroup: RequestHandler;
  listCoordinatorTopicProposals: RequestHandler;
  submitTopicProposal: RequestHandler;
  listTopicProposals: RequestHandler;
  decideTopicProposal: RequestHandler;
  respondTopicAlternative: RequestHandler;
  listSupervisors: RequestHandler;
  assignSupervisor: RequestHandler;
  reassignSupervisor: RequestHandler;
  listMilestones: RequestHandler;
  createMilestone: RequestHandler;
  updateMilestone: RequestHandler;
  deleteMilestone: RequestHandler;
  reorderMilestones: RequestHandler;
  updateProgrammeGuidelines: RequestHandler;
  getProjectWorkspace: RequestHandler;
  listSupervisorDashboardProjects: RequestHandler;
  coordinatorProgressMonitoring: RequestHandler;
  createExaminationPanel: RequestHandler;
  listExaminationPanels: RequestHandler;
  appointExaminers: RequestHandler;
  assignExaminer: RequestHandler;
  listProjectExaminers: RequestHandler;
  removeExaminer: RequestHandler;
  createDefenceSchedule: RequestHandler;
  listDefenceSchedules: RequestHandler;
  getDefenceSchedule: RequestHandler;
  updateDefenceSchedule: RequestHandler;
  deleteDefenceSchedule: RequestHandler;
  completeDefenceSchedule: RequestHandler;
  assessmentMonitoring: RequestHandler;
  consolidatedSheet: RequestHandler;
  consolidateProject: RequestHandler;
  assessmentReminder: RequestHandler;
  approveResults: RequestHandler;
  publishResults: RequestHandler;
}

export function createCoordinatorController(deps: {
  cohortStudentService: CohortStudentService;
  allocationGroupService: AllocationGroupService;
  topicProposalService: TopicProposalService;
  supervisorAssignmentService: SupervisorAssignmentService;
  milestoneService: MilestoneService;
  workspaceProgressService: WorkspaceProgressService;
  examinerAppointmentService: ExaminerAppointmentService;
  defenceScheduleService: DefenceScheduleService;
  assessmentMonitoringService: AssessmentMonitoringService;
  resultsPublicationService: ResultsPublicationService;
}): CoordinatorController {
  const cohortService = deps.cohortStudentService;
  const allocationService = deps.allocationGroupService;
  const topicService = deps.topicProposalService;
  const supervisorService = deps.supervisorAssignmentService;
  const milestoneService = deps.milestoneService;
  const workspaceProgressService = deps.workspaceProgressService;
  const examinerService = deps.examinerAppointmentService;
  const defenceService = deps.defenceScheduleService;
  const monitoringService = deps.assessmentMonitoringService;
  const resultsService = deps.resultsPublicationService;

  const listStudents: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query = getValidatedQuery<ListCohortStudentsQuery>(req);
    res.status(200).json(await cohortService.listStudents({ ...scope, query }));
  };

  const registerStudent: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<RegisterCohortStudentBody>(req);
    res
      .status(201)
      .json(await cohortService.registerStudent({ ...scope, body }));
  };

  const bulkImportStudents: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { dry_run } = getValidatedQuery<BulkImportCohortStudentsQuery>(req);
    const csvText = readCsvUploadText(req.file);
    const report = await cohortService.bulkImportStudents({
      ...scope,
      csvText,
      dryRun: dry_run,
    });
    if (dry_run) {
      // Preview: always the report; nothing was written.
      res.status(200).json(report);
      return;
    }
    if (!report.valid) {
      // Confirm step rejected atomically; the report rides as an RFC 9457
      // extension member, exactly as the F-13 bulk import.
      throw new AppError(
        ERROR_CODES.VALIDATION_ERROR,
        "The cohort import was rejected; no students were registered. See import_report for the per-row errors.",
        undefined,
        { import_report: report },
      );
    }
    res.status(201).json(report);
  };

  const updateStudent: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { registration_id } =
      getValidatedParams<CohortStudentIdParams>(req);
    const body = getValidatedBody<UpdateCohortStudentBody>(req);
    res.status(200).json(
      await cohortService.updateStudent({
        ...scope,
        registrationId: registration_id,
        body,
      }),
    );
  };

  const removeStudent: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { registration_id } =
      getValidatedParams<CohortStudentIdParams>(req);
    res.status(200).json(
      await cohortService.removeStudent({
        ...scope,
        registrationId: registration_id,
      }),
    );
  };

  const allocateIndividual: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<AllocateIndividualBody>(req);
    res
      .status(201)
      .json(await allocationService.allocateIndividual({ ...scope, body }));
  };

  const listGroups: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query = getValidatedQuery<ListGroupsQuery>(req);
    res.status(200).json(await allocationService.listGroups({ ...scope, query }));
  };

  const createGroup: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<CreateGroupBody>(req);
    res.status(201).json(await allocationService.createGroup({ ...scope, body }));
  };

  const getGroup: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id } = getValidatedParams<GroupIdParams>(req);
    res
      .status(200)
      .json(await allocationService.getGroup({ ...scope, groupId: group_id }));
  };

  const updateGroupSubmitter: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id } = getValidatedParams<GroupIdParams>(req);
    const body = getValidatedBody<UpdateGroupSubmitterBody>(req);
    res.status(200).json(
      await allocationService.updateGroupSubmitter({
        ...scope,
        groupId: group_id,
        body,
      }),
    );
  };

  const addGroupMember: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id } = getValidatedParams<GroupIdParams>(req);
    const body = getValidatedBody<AddGroupMemberBody>(req);
    res.status(200).json(
      await allocationService.addGroupMember({ ...scope, groupId: group_id, body }),
    );
  };

  const removeGroupMember: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id, registration_id } =
      getValidatedParams<GroupMemberParams>(req);
    const body = getValidatedBody<RemoveGroupMemberBody>(req);
    res.status(200).json(
      await allocationService.removeGroupMember({
        ...scope,
        groupId: group_id,
        registrationId: registration_id,
        body,
      }),
    );
  };

  const transferGroupMember: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { group_id, registration_id } =
      getValidatedParams<GroupMemberParams>(req);
    const body = getValidatedBody<TransferGroupMemberBody>(req);
    res.status(200).json(
      await allocationService.transferGroupMember({
        ...scope,
        groupId: group_id,
        registrationId: registration_id,
        body,
      }),
    );
  };

  /**
   * `GET /projects/{project_id}/group` (FR-076): per-project roster for
   * group members, the assigned supervisor and the coordinator of scope.
   * The PEP has enforced session/tenant/confidentiality; relationship
   * authorization happens in the service via `loadProjectAccess`.
   */
  const getProjectGroup: RequestHandler = async (req, res) => {
    const context = req.tenantContext;
    const auth = req.authContext;
    if (context === undefined || auth === undefined || auth.institutionId === null) {
      throw new AppError(
        ERROR_CODES.UNAUTHORIZED_SESSION,
        "The request reached a project handler without a policy enforcement context.",
      );
    }
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const appointmentId =
      auth.activeRole === RoleCode.PROJECT_COORDINATOR
        ? requireCoordinatorActor(req).appointmentId
        : null;
    res.status(200).json(
      await allocationService.getProjectGroup({
        institutionId: auth.institutionId,
        tenantContext: context,
        actor: {
          userId: auth.userId,
          activeRole: auth.activeRole,
          ip: req.ip ?? null,
        },
        appointmentId,
        projectId: project_id,
      }),
    );
  };

  /** `GET /coordinator/topic-proposals` (FR-069): read-only monitoring. */
  const listCoordinatorTopicProposals: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query =
      getValidatedQuery<ListCoordinatorTopicProposalsQuery>(req);
    res
      .status(200)
      .json(await topicService.listCoordinatorTopicProposals({ ...scope, query }));
  };

  /**
   * Per-project topic handlers (F-20): PEP enforced session/tenant/
   * confidentiality; relationship authorization (owner, designated
   * submitter, assigned supervisor, coordinator-of-scope) happens in the
   * service via `loadProjectAccess`.
   */
  const projectCommand = (req: Parameters<RequestHandler>[0]) => {
    const context = req.tenantContext;
    const auth = req.authContext;
    if (context === undefined || auth === undefined || auth.institutionId === null) {
      throw new AppError(
        ERROR_CODES.UNAUTHORIZED_SESSION,
        "The request reached a project handler without a policy enforcement context.",
      );
    }
    return {
      institutionId: auth.institutionId,
      tenantContext: context,
      actor: {
        userId: auth.userId,
        activeRole: auth.activeRole,
        ip: req.ip ?? null,
      },
      appointmentId:
        auth.activeRole === RoleCode.PROJECT_COORDINATOR
          ? requireCoordinatorActor(req).appointmentId
          : null,
    };
  };

  const submitTopicProposal: RequestHandler = async (req, res) => {
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const body = getValidatedBody<SubmitTopicProposalBody>(req);
    res.status(201).json(
      await topicService.submitProposal({
        ...projectCommand(req),
        projectId: project_id,
        body,
      }),
    );
  };

  const listTopicProposals: RequestHandler = async (req, res) => {
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const query = getValidatedQuery<ListTopicProposalsQuery>(req);
    res.status(200).json(
      await topicService.listProposals({
        ...projectCommand(req),
        projectId: project_id,
        query,
      }),
    );
  };

  const decideTopicProposal: RequestHandler = async (req, res) => {
    const { project_id, proposal_id } =
      getValidatedParams<TopicProposalParams>(req);
    const body = getValidatedBody<TopicDecisionBody>(req);
    res.status(200).json(
      await topicService.decideProposal({
        ...projectCommand(req),
        projectId: project_id,
        proposalId: proposal_id,
        body,
      }),
    );
  };

  const respondTopicAlternative: RequestHandler = async (req, res) => {
    const { project_id, proposal_id } =
      getValidatedParams<TopicProposalParams>(req);
    const body = getValidatedBody<TopicAlternativeResponseBody>(req);
    res.status(200).json(
      await topicService.respondToAlternative({
        ...projectCommand(req),
        projectId: project_id,
        proposalId: proposal_id,
        body,
      }),
    );
  };

  /** `GET /coordinator/supervisors` (F-24 selector, F-25-lite counts). */
  const listSupervisors: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query = getValidatedQuery<ListCoordinatorSupervisorsQuery>(req);
    res
      .status(200)
      .json(await supervisorService.listSupervisors({ ...scope, query }));
  };

  /** `POST /coordinator/projects/assign-supervisor` (FR-081/FR-082). */
  const assignSupervisor: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<AssignSupervisorBody>(req);
    res
      .status(201)
      .json(await supervisorService.assignSupervisor({ ...scope, body }));
  };

  /** `POST /coordinator/projects/{project_id}/reassign-supervisor` (FR-084). */
  const reassignSupervisor: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const body = getValidatedBody<ReassignSupervisorBody>(req);
    res.status(200).json(
      await supervisorService.reassignSupervisor({
        ...scope,
        projectId: project_id,
        body,
      }),
    );
  };

  /** `GET /coordinator/milestones` (F-29/F-30 configuration + guidelines). */
  const listMilestones: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    res.status(200).json(await milestoneService.listMilestones({ ...scope }));
  };

  /** `POST /coordinator/milestones` (FR-089/FR-093 append). */
  const createMilestone: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<CreateMilestoneBody>(req);
    res
      .status(201)
      .json(await milestoneService.createMilestone({ ...scope, body }));
  };

  /** `PATCH /coordinator/milestones/{milestone_id}` (FR-091/FR-093). */
  const updateMilestone: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { milestone_id } = getValidatedParams<MilestoneIdParams>(req);
    const body = getValidatedBody<UpdateMilestoneBody>(req);
    res.status(200).json(
      await milestoneService.updateMilestone({
        ...scope,
        milestoneId: milestone_id,
        body,
      }),
    );
  };

  /** `DELETE /coordinator/milestones/{milestone_id}` (FR-091, decision 7). */
  const deleteMilestone: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { milestone_id } = getValidatedParams<MilestoneIdParams>(req);
    res.status(200).json(
      await milestoneService.deleteMilestone({
        ...scope,
        milestoneId: milestone_id,
      }),
    );
  };

  /** `PUT /coordinator/milestones/order` (FR-091 reorder). */
  const reorderMilestones: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<ReorderMilestonesBody>(req);
    res
      .status(200)
      .json(await milestoneService.reorderMilestones({ ...scope, body }));
  };

  /** `PUT /coordinator/programme-guidelines` (FR-087). */
  const updateProgrammeGuidelines: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<UpdateProgrammeGuidelinesBody>(req);
    res.status(200).json(
      await milestoneService.updateProgrammeGuidelines({ ...scope, body }),
    );
  };

  /** `GET /projects/{project_id}/workspace` (F-28/F-36, relationship). */
  const getProjectWorkspace: RequestHandler = async (req, res) => {
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    res.status(200).json(
      await workspaceProgressService.getProjectWorkspace({
        ...projectCommand(req),
        projectId: project_id,
      }),
    );
  };

  /** `GET /supervisor/dashboard/projects` (F-28/F-31, SEC-12). */
  const listSupervisorDashboardProjects: RequestHandler = async (req, res) => {
    const context = req.tenantContext;
    const auth = req.authContext;
    if (context === undefined || auth === undefined || auth.institutionId === null) {
      throw new AppError(
        ERROR_CODES.UNAUTHORIZED_SESSION,
        "The request reached a supervisor handler without a policy enforcement context.",
      );
    }
    const query =
      getValidatedQuery<ListSupervisorDashboardProjectsQuery>(req);
    res.status(200).json(
      await workspaceProgressService.listSupervisorDashboardProjects({
        institutionId: auth.institutionId,
        tenantContext: context,
        actor: {
          userId: auth.userId,
          activeRole: auth.activeRole,
          ip: req.ip ?? null,
        },
        query,
      }),
    );
  };

  /** `GET /coordinator/progress-monitoring` (F-31, metadata-only). */
  const coordinatorProgressMonitoring: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query =
      getValidatedQuery<CoordinatorProgressMonitoringQuery>(req);
    res.status(200).json(
      await workspaceProgressService.coordinatorProgressMonitoring({
        ...scope,
        query,
      }),
    );
  };

  /** `POST /coordinator/examination-panels` (F-47, FR-158/FR-159). */
  const createExaminationPanel: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<CreateExaminationPanelBody>(req);
    res.status(201).json(await examinerService.createPanel({ ...scope, body }));
  };

  /** `GET /coordinator/examination-panels` (F-47). */
  const listExaminationPanels: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    res.status(200).json(await examinerService.listPanels({ ...scope }));
  };

  /** `POST /coordinator/projects/{project_id}/examiners` (F-46). */
  const appointExaminers: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const body = getValidatedBody<AppointExaminersBody>(req);
    res.status(201).json(
      await examinerService.appointExaminers({
        ...scope,
        projectId: project_id,
        body,
      }),
    );
  };

  /** `POST /coordinator/projects/assign-examiner` (FR-155 bulk). */
  const assignExaminer: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<AssignExaminerBody>(req);
    res.status(201).json(await examinerService.assignExaminer({ ...scope, body }));
  };

  /** `GET /coordinator/projects/{project_id}/examiners` (F-46/F-47). */
  const listProjectExaminers: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    res.status(200).json(
      await examinerService.listProjectExaminers({
        ...scope,
        projectId: project_id,
      }),
    );
  };

  /** `DELETE .../examiners/{appointment_id}` (FR-157 soft-remove). */
  const removeExaminer: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id, appointment_id } =
      getValidatedParams<ProjectExaminerParams>(req);
    const body = getValidatedBody<RemoveExaminerBody>(req);
    res.status(200).json(
      await examinerService.removeExaminer({
        ...scope,
        projectId: project_id,
        examinerAppointmentId: appointment_id,
        body,
      }),
    );
  };

  /** `POST /coordinator/defence-schedules` (F-49, FR-165). */
  const createDefenceSchedule: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<CreateDefenceScheduleBody>(req);
    res.status(201).json(await defenceService.createSchedule({ ...scope, body }));
  };

  /** `GET /coordinator/defence-schedules` (F-49 list for IDs). */
  const listDefenceSchedules: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    res.status(200).json(await defenceService.listSchedules({ ...scope }));
  };

  /** `GET /coordinator/defence-schedules/{schedule_id}` (F-49). */
  const getDefenceSchedule: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { schedule_id } = getValidatedParams<DefenceScheduleIdParams>(req);
    res
      .status(200)
      .json(await defenceService.getSchedule({ ...scope, scheduleId: schedule_id }));
  };

  /** `PATCH /coordinator/defence-schedules/{schedule_id}` (FR-167). */
  const updateDefenceSchedule: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { schedule_id } = getValidatedParams<DefenceScheduleIdParams>(req);
    const body = getValidatedBody<UpdateDefenceScheduleBody>(req);
    res
      .status(200)
      .json(
        await defenceService.updateSchedule({
          ...scope,
          scheduleId: schedule_id,
          body,
        }),
      );
  };

  /** `DELETE /coordinator/defence-schedules/{schedule_id}` (decision 8). */
  const deleteDefenceSchedule: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { schedule_id } = getValidatedParams<DefenceScheduleIdParams>(req);
    res
      .status(200)
      .json(
        await defenceService.deleteSchedule({ ...scope, scheduleId: schedule_id }),
      );
  };

  /** `POST /coordinator/defence-schedules/{schedule_id}/complete` (decision 11). */
  const completeDefenceSchedule: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { schedule_id } = getValidatedParams<DefenceScheduleIdParams>(req);
    res
      .status(200)
      .json(
        await defenceService.completeSchedule({
          ...scope,
          scheduleId: schedule_id,
        }),
      );
  };

  /** `GET /coordinator/assessments/monitoring` (F-57, FR-199). */
  const assessmentMonitoring: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const query = getValidatedQuery<AssessmentMonitoringQuery>(req);
    res
      .status(200)
      .json(await monitoringService.monitoring({ ...scope, query }));
  };

  /** `GET /coordinator/projects/{id}/consolidated-sheet` (F-58). */
  const consolidatedSheet: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    res.status(200).json(
      await monitoringService.consolidatedSheet({
        ...scope,
        projectId: project_id,
      }),
    );
  };

  /** `POST /coordinator/projects/{id}/consolidate` (FR-202 refresh). */
  const consolidateProject: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    res.status(200).json(
      await monitoringService.consolidate({
        ...scope,
        projectId: project_id,
      }),
    );
  };

  /** `POST /coordinator/projects/{id}/assessments/reminder` (FR-201). */
  const assessmentReminder: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const { project_id } = getValidatedParams<ProjectIdParams>(req);
    const body = getValidatedBody<AssessmentReminderBody>(req);
    res.status(200).json(
      await monitoringService.sendReminder({
        ...scope,
        projectId: project_id,
        body,
      }),
    );
  };

  /** `POST /coordinator/projects/approve-results` (F-59, FR-204). */
  const approveResults: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<ApproveResultsBody>(req);
    res
      .status(200)
      .json(await resultsService.approveResults({ ...scope, body }));
  };

  /** `POST /coordinator/projects/publish-results` (F-60, FR-208). */
  const publishResults: RequestHandler = async (req, res) => {
    const scope = requireCoordinatorActor(req);
    const body = getValidatedBody<PublishResultsBody>(req);
    res
      .status(200)
      .json(await resultsService.publishResults({ ...scope, body }));
  };

  return {
    listStudents,
    registerStudent,
    bulkImportStudents,
    updateStudent,
    removeStudent,
    allocateIndividual,
    listGroups,
    createGroup,
    getGroup,
    updateGroupSubmitter,
    addGroupMember,
    removeGroupMember,
    transferGroupMember,
    getProjectGroup,
    listCoordinatorTopicProposals,
    submitTopicProposal,
    listTopicProposals,
    decideTopicProposal,
    respondTopicAlternative,
    listSupervisors,
    assignSupervisor,
    reassignSupervisor,
    listMilestones,
    createMilestone,
    updateMilestone,
    deleteMilestone,
    reorderMilestones,
    updateProgrammeGuidelines,
    getProjectWorkspace,
    listSupervisorDashboardProjects,
    coordinatorProgressMonitoring,
    createExaminationPanel,
    listExaminationPanels,
    appointExaminers,
    assignExaminer,
    listProjectExaminers,
    removeExaminer,
    createDefenceSchedule,
    listDefenceSchedules,
    getDefenceSchedule,
    updateDefenceSchedule,
    deleteDefenceSchedule,
    completeDefenceSchedule,
    assessmentMonitoring,
    consolidatedSheet,
    consolidateProject,
    assessmentReminder,
    approveResults,
    publishResults,
  };
}
