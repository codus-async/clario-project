import {
  ProjectArrangement,
  ProjectType,
  RoleCode,
  StudentCohortStatus,
  TopicProposalStatus,
  UserAccountStatus,
  type SupervisorEligibilityStatus,
  type AcademicEntityStatus,
  type ProjectLifecycleStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  Prisma,
  type project_arrangement_enum,
  type student_cohort_status_enum,
} from "../../generated/prisma/client.js";
import {
  AUDIT_ACTIONS,
  type AuditActionCode,
  type AuditStateSnapshot,
} from "../../infrastructure/audit/audit-writer.js";
import {
  PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT,
  PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
  PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import {
  serializeProjectGroup,
  type ProjectAllocationWire,
  type ProjectGroupMemberWire,
  type ProjectGroupRow,
  type ProjectGroupWire,
} from "./allocation-group.serializer.js";
import type {
  AddGroupMemberCommand,
  AddGroupMemberResult,
  AllocateIndividualCommand,
  AllocateIndividualResult,
  CreateGroupCommand,
  CreateGroupResult,
  GetGroupCommand,
  GetGroupResult,
  GetProjectGroupCommand,
  GetProjectGroupResult,
  ListGroupsCommand,
  ListGroupsResult,
  RemoveGroupMemberCommand,
  RemoveGroupMemberResult,
  TransferGroupMemberCommand,
  TransferGroupMemberResult,
  UpdateGroupSubmitterCommand,
  UpdateGroupSubmitterResult,
} from "./allocation-group.types.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import { materialiseProjectMilestoneStates } from "./milestone-state.js";
import {
  assertCoordinatorCommand,
  assertCoordinatorScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type {
  CoordinatorActor,
  CoordinatorScope,
} from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import { loadProjectAccess } from "./project-access.js";

type Tx = Prisma.TransactionClient;

/**
 * F-21/F-22/F-23 allocation, groups and submitter authority (REST Module C,
 * FR-070–FR-080), Slice 4 Step 3.
 *
 * Allocate-first (approved decision 1): the Coordinator creates the
 * INDIVIDUAL or GROUP project shell for registered cohort students, topics
 * follow in Step 4 and supervisor assignment in Step 5 (BR-04/BR-05
 * intact). Scope comes from the session-bound appointment re-loaded
 * in-transaction (BR-03); the whole `/coordinator` prefix is
 * PEP-confidential (IA/PA denied, F-18). Writes pass the Step 0 guard:
 * UPCOMING + ACTIVE sessions writable, CLOSED read-only (AC-F12-03,
 * decision 5), programme must be ACTIVE. Reads stay open in closed
 * sessions.
 *
 * Invariants are service-enforced under the per-institution lifecycle
 * lock (the DB has no unique for one-active-project-per-registration):
 * one active project per student per Programme+Session (FR-071), group
 * minimum two with no maximum (BR-07, decision 6), exactly one designated
 * submitter at all times (BR-08, decision 6 narrows FR-074/FR-078's "at
 * least one"), DEACTIVATED students cannot be allocated (decision 15).
 * Membership adjustment is Coordinator-only, audited with a mandatory
 * justification, and only before topic approval (FR-077, OD-01,
 * decision 7) — never student-initiated (AC-F22-03). Member rows are
 * unique per registration, so removal archives the row and re-adding or
 * transferring moves/reactivates it, never duplicates it.
 *
 * Every mutation is audited in-transaction with IDs/status/counts only;
 * group assignment, submitter transfer and membership notifications leave
 * through the outbox, email-only, summary context only (FR-075/FR-077/
 * FR-078, FR-248). Individual allocation has no spec'd notification event,
 * so it is audit-only. The F-36 shared workspace is Slice 5 — the roster
 * endpoints are the interim surface (FR-076).
 */

const GROUP_SELECT = {
  id: true,
  institution_id: true,
  programme_id: true,
  academic_session_id: true,
  project_id: true,
  group_code: true,
  created_at: true,
  updated_at: true,
} as const;

const REGISTRATION_SELECT = {
  id: true,
  student_user_id: true,
  matriculation_number: true,
  cohort_status: true,
  arrangement_type: true,
  project_id: true,
  group_id: true,
} as const;

interface RegistrationRow {
  id: string;
  student_user_id: string;
  matriculation_number: string;
  cohort_status: string;
  arrangement_type: string;
  project_id: string | null;
  group_id: string | null;
}

interface StudentUserRow {
  id: string;
  full_name: string;
  email: string;
  account_status: string;
}

interface MemberRow {
  id: string;
  group_id: string;
  project_id: string;
  student_registration_id: string;
  student_user_id: string;
  is_designated_submitter: boolean;
  member_status: string;
  joined_at: Date;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function registrationNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Cohort registration not found.",
  );
}

function groupNotFound(): AppError {
  return new AppError(
    ERROR_CODES.RESOURCE_NOT_FOUND,
    "Project group not found.",
  );
}

function alreadyAllocated(field: string): AppError {
  return validationError(
    field,
    "This student is already allocated to a project in this programme and academic session; a student can belong to at most one active project (FR-071).",
  );
}

export interface AllocationGroupServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class AllocationGroupService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: AllocationGroupServiceDeps) {
    this.deps = deps.dependencies;
  }

  private async loadScope(
    tx: Tx,
    command: {
      institutionId: string;
      appointmentId: string;
      actor: CoordinatorActor;
    },
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async requireInstitutionName(
    tx: Tx,
    institutionId: string,
  ): Promise<string> {
    const row = await tx.institutions.findUnique({
      where: { id: institutionId },
      select: { name: true },
    });
    if (row === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Institution not found.",
      );
    }
    return row.name;
  }

  /**
   * Loads registrations that must all belong to the appointment scope.
   * Any id outside the scope (or another tenant, invisible under RLS)
   * reads as 404, indistinguishable from nonexistent (BR-03).
   */
  private async requireRegistrationsInScope(
    tx: Tx,
    scope: CoordinatorScope,
    registrationIds: readonly string[],
  ): Promise<Map<string, RegistrationRow>> {
    const rows = await tx.student_project_registrations.findMany({
      where: {
        id: { in: [...registrationIds] },
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: REGISTRATION_SELECT,
    });
    if (rows.length !== registrationIds.length) {
      throw registrationNotFound();
    }
    return new Map(rows.map((row) => [row.id, row]));
  }

  private async loadUsers(
    tx: Tx,
    institutionId: string,
    userIds: readonly string[],
  ): Promise<Map<string, StudentUserRow>> {
    const rows = await tx.users.findMany({
      where: { id: { in: [...new Set(userIds)] }, institution_id: institutionId },
      select: {
        id: true,
        full_name: true,
        email: true,
        account_status: true,
      },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  /**
   * Allocation eligibility (FR-070/FR-071, decision 15): registered in the
   * cohort, not yet allocated, and not DEACTIVATED. INVITED students may
   * be allocated; workspace/topic rights bite once ACTIVE.
   */
  private assertAllocatable(
    registration: RegistrationRow,
    user: StudentUserRow | undefined,
    field: string,
  ): void {
    if (
      registration.arrangement_type !== ProjectArrangement.UNASSIGNED ||
      registration.project_id !== null ||
      registration.group_id !== null ||
      registration.cohort_status !==
        StudentCohortStatus.REGISTERED_AWAITING_TOPIC
    ) {
      throw alreadyAllocated(field);
    }
    if (
      user === undefined ||
      user.account_status === UserAccountStatus.DEACTIVATED
    ) {
      throw validationError(
        field,
        "A deactivated student cannot be allocated to a project.",
      );
    }
  }

  private async requireGroupInScope(
    tx: Tx,
    scope: CoordinatorScope,
    groupId: string,
  ): Promise<ProjectGroupRow> {
    const group = await tx.project_groups.findFirst({
      where: {
        id: groupId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: GROUP_SELECT,
    });
    if (group === null) {
      throw groupNotFound();
    }
    return group;
  }

  private async loadActiveMembers(
    tx: Tx,
    institutionId: string,
    groupIds: readonly string[],
  ): Promise<MemberRow[]> {
    if (groupIds.length === 0) {
      return [];
    }
    return tx.project_group_members.findMany({
      where: {
        institution_id: institutionId,
        group_id: { in: [...groupIds] },
        member_status: "ACTIVE",
      },
      select: {
        id: true,
        group_id: true,
        project_id: true,
        student_registration_id: true,
        student_user_id: true,
        is_designated_submitter: true,
        member_status: true,
        joined_at: true,
      },
    });
  }

  /**
   * Derives wire groups for a page of group rows: project type/lifecycle,
   * active roster ordered by matriculation number (FR-076), current topic
   * status and assigned-supervisor name via ACTIVE supervision history
   * (FR-073 dashboard fields; no topic content).
   */
  private async deriveGroups(
    tx: Tx,
    institutionId: string,
    groups: ProjectGroupRow[],
  ): Promise<ProjectGroupWire[]> {
    if (groups.length === 0) {
      return [];
    }
    const projectIds = groups.map((group) => group.project_id);
    const projects = await tx.projects.findMany({
      where: { id: { in: projectIds }, institution_id: institutionId },
      select: { id: true, project_type: true, lifecycle_status: true },
    });
    const projectById = new Map(projects.map((row) => [row.id, row]));

    const members = await this.loadActiveMembers(
      tx,
      institutionId,
      groups.map((group) => group.id),
    );
    const registrations =
      members.length === 0
        ? []
        : await tx.student_project_registrations.findMany({
            where: {
              id: { in: members.map((m) => m.student_registration_id) },
              institution_id: institutionId,
            },
            select: { id: true, matriculation_number: true },
          });
    const matriculationByRegistration = new Map(
      registrations.map((row) => [row.id, row.matriculation_number]),
    );
    const users = await this.loadUsers(
      tx,
      institutionId,
      members.map((m) => m.student_user_id),
    );

    const proposals = await tx.topic_proposals.findMany({
      where: { institution_id: institutionId, project_id: { in: projectIds } },
      orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
      select: { project_id: true, status: true },
    });
    const topicStatusByProject = new Map<string, TopicProposalStatus>();
    for (const proposal of proposals) {
      if (!topicStatusByProject.has(proposal.project_id)) {
        topicStatusByProject.set(
          proposal.project_id,
          proposal.status as TopicProposalStatus,
        );
      }
    }

    const assignments = await tx.project_supervision_history.findMany({
      where: {
        institution_id: institutionId,
        project_id: { in: projectIds },
        assignment_status: "ACTIVE",
      },
      select: {
        project_id: true,
        supervisor_user_id: true,
        supervisor_record_id: true,
      },
    });
    const supervisorRecords =
      assignments.length === 0
        ? []
        : await tx.supervisor_records.findMany({
            where: {
              institution_id: institutionId,
              id: {
                in: [
                  ...new Set(
                    assignments.map((row) => row.supervisor_record_id),
                  ),
                ],
              },
            },
            select: { id: true, eligibility_status: true },
          });
    const eligibilityByRecord = new Map(
      supervisorRecords.map((row) => [
        row.id,
        row.eligibility_status as SupervisorEligibilityStatus,
      ]),
    );
    const supervisorEligibilityByProject = new Map(
      assignments.map((row) => [
        row.project_id,
        eligibilityByRecord.get(row.supervisor_record_id) ?? null,
      ]),
    );
    const supervisors = await this.loadUsers(
      tx,
      institutionId,
      assignments.map((row) => row.supervisor_user_id),
    );
    const supervisorNameByProject = new Map(
      assignments.map((row) => [
        row.project_id,
        supervisors.get(row.supervisor_user_id)?.full_name ?? null,
      ]),
    );

    return groups.map((group) => {
      const project = projectById.get(group.project_id);
      const roster: ProjectGroupMemberWire[] = members
        .filter((member) => member.group_id === group.id)
        .map((member) => {
          const user = users.get(member.student_user_id);
          return {
            student_registration_id: member.student_registration_id,
            student_user_id: member.student_user_id,
            full_name: user?.full_name ?? "",
            email: user?.email ?? "",
            matriculation_number:
              matriculationByRegistration.get(
                member.student_registration_id,
              ) ?? "",
            student_account_status: (user?.account_status ??
              UserAccountStatus.DEACTIVATED) as UserAccountStatus,
            is_designated_submitter: member.is_designated_submitter,
            member_status: member.member_status as AcademicEntityStatus,
            joined_at: member.joined_at.toISOString(),
          };
        })
        .sort(
          (a, b) =>
            a.matriculation_number.localeCompare(b.matriculation_number) ||
            a.student_registration_id.localeCompare(
              b.student_registration_id,
            ),
        );
      return serializeProjectGroup(group, {
        projectType: (project?.project_type ??
          ProjectType.GROUP) as ProjectType,
        lifecycleStatus: (project?.lifecycle_status ??
          "TOPIC_PROPOSAL") as ProjectLifecycleStatus,
        topicStatus: topicStatusByProject.get(group.project_id) ?? null,
        assignedSupervisorName:
          supervisorNameByProject.get(group.project_id) ?? null,
        assignedSupervisorEligibilityStatus:
          supervisorEligibilityByProject.get(group.project_id) ?? null,
        members: roster,
      });
    });
  }

  private async serializeGroup(
    tx: Tx,
    institutionId: string,
    group: ProjectGroupRow,
  ): Promise<ProjectGroupWire> {
    const [wire] = await this.deriveGroups(tx, institutionId, [group]);
    if (wire === undefined) {
      throw new Error("group did not serialise");
    }
    return wire;
  }

  /**
   * OD-01 cut-off (decision 7): membership adjustment only before topic
   * approval. An APPROVED proposal (or a locked approved title) fixes
   * membership for Slice 4.
   */
  private async assertTopicNotApproved(
    tx: Tx,
    institutionId: string,
    projectId: string,
  ): Promise<void> {
    const project = await tx.projects.findFirst({
      where: { id: projectId, institution_id: institutionId },
      select: { approved_topic_title: true },
    });
    const approved = await tx.topic_proposals.findFirst({
      where: {
        institution_id: institutionId,
        project_id: projectId,
        status: TopicProposalStatus.APPROVED,
      },
      select: { id: true },
    });
    if (approved !== null || project?.approved_topic_title != null) {
      throw validationError(
        "group_id",
        "Group membership cannot be adjusted after topic approval (FR-077, OD-01).",
      );
    }
  }

  /** Group notification on the outbox; summary context only (FR-248). */
  private async enqueueGroupNotification(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      institutionName: string;
      eventType: string;
      groupId: string;
      groupCode: string;
      student: StudentUserRow;
      extra: Record<string, string | boolean>;
    },
  ): Promise<void> {
    await tx.transactional_outbox_events.create({
      data: {
        institution_id: input.scope.institutionId,
        event_type: input.eventType,
        aggregate_type: "project_group",
        aggregate_id: input.groupId,
        payload_jsonb: {
          institution_id: input.scope.institutionId,
          institution_name: input.institutionName,
          email: input.student.email,
          full_name: input.student.full_name,
          programme_name: input.scope.programmeName,
          programme_code: input.scope.programmeCode,
          academic_session_label: input.scope.academicSessionLabel,
          group_code: input.groupCode,
          ...input.extra,
        } satisfies Prisma.InputJsonObject,
      },
    });
  }

  private async audit(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      actor: CoordinatorActor;
      actionCode: AuditActionCode;
      targetEntityType: string;
      targetEntityId: string;
      projectId: string;
      previousState?: Record<string, AuditStateSnapshot>;
      resultingState?: Record<string, AuditStateSnapshot>;
      justificationReason?: string;
    },
  ): Promise<void> {
    await appendCoordinatorAudit(
      this.deps.auditWriter.appendAuditRecord,
      tx,
      {
        scope: input.scope,
        actor: input.actor,
        actionCode: input.actionCode,
        targetEntityType: input.targetEntityType,
        targetEntityId: input.targetEntityId,
        projectId: input.projectId,
        isConfidentialAcademicPayload: true,
        ...(input.previousState !== undefined
          ? { previousState: input.previousState }
          : {}),
        ...(input.resultingState !== undefined
          ? { resultingState: input.resultingState }
          : {}),
        ...(input.justificationReason !== undefined
          ? { justificationReason: input.justificationReason }
          : {}),
      },
    );
  }

  // -------------------------------------------------------------------------
  // Individual allocation (FR-070/FR-071, AC-F21-01/02)
  // -------------------------------------------------------------------------

  async allocateIndividual(
    command: AllocateIndividualCommand,
  ): Promise<AllocateIndividualResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const registrationId = command.body.student_registration_id;
        const registrations = await this.requireRegistrationsInScope(
          tx,
          scope,
          [registrationId],
        );
        const registration = registrations.get(registrationId);
        if (registration === undefined) {
          throw registrationNotFound();
        }
        const users = await this.loadUsers(tx, scope.institutionId, [
          registration.student_user_id,
        ]);
        this.assertAllocatable(
          registration,
          users.get(registration.student_user_id),
          "student_registration_id",
        );

        const project = await tx.projects.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            project_type: ProjectType.INDIVIDUAL,
          },
          select: { id: true, lifecycle_status: true },
        });
        // Slice 5 Step 1: materialise milestone states for the new
        // project (all LOCKED until topic approval, FR-090).
        await materialiseProjectMilestoneStates(tx, {
          institutionId: scope.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          projectId: project.id,
        });
        await tx.student_project_registrations.update({
          where: { id: registration.id },
          data: {
            arrangement_type: ProjectArrangement.INDIVIDUAL as project_arrangement_enum,
            cohort_status: StudentCohortStatus.ALLOCATED as student_cohort_status_enum,
            project_id: project.id,
            group_id: null,
            updated_at: new Date(),
          },
        });
        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.INDIVIDUAL_PROJECT_ALLOCATED,
          targetEntityType: "projects",
          targetEntityId: project.id,
          projectId: project.id,
          previousState: {
            student_registration_id: registration.id,
            arrangement_type: registration.arrangement_type,
            cohort_status: registration.cohort_status,
          },
          resultingState: {
            student_registration_id: registration.id,
            arrangement_type: ProjectArrangement.INDIVIDUAL,
            cohort_status: StudentCohortStatus.ALLOCATED,
            project_type: ProjectType.INDIVIDUAL,
          },
        });

        const wire: ProjectAllocationWire = {
          project_id: project.id,
          institution_id: scope.institutionId,
          programme_id: scope.programmeId,
          academic_session_id: scope.academicSessionId,
          project_type: ProjectType.INDIVIDUAL,
          lifecycle_status: project.lifecycle_status as ProjectLifecycleStatus,
          student_registration_id: registration.id,
          arrangement_type: ProjectArrangement.INDIVIDUAL,
          cohort_status: StudentCohortStatus.ALLOCATED,
        };
        return wire;
      },
    );
  }

  // -------------------------------------------------------------------------
  // Groups (FR-074–FR-076, AC-F22-01/02)
  // -------------------------------------------------------------------------

  async createGroup(
    command: CreateGroupCommand,
  ): Promise<CreateGroupResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const { body } = command;

        const duplicateCode = await tx.project_groups.findFirst({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            group_code: { equals: body.group_code, mode: "insensitive" },
          },
          select: { id: true },
        });
        if (duplicateCode !== null) {
          throw validationError(
            "group_code",
            "A group with this code already exists in this programme and academic session (FR-074).",
          );
        }

        const memberIds = body.member_student_registration_ids;
        const registrations = await this.requireRegistrationsInScope(
          tx,
          scope,
          memberIds,
        );
        const users = await this.loadUsers(
          tx,
          scope.institutionId,
          memberIds.map(
            (id) => registrations.get(id)?.student_user_id ?? "",
          ),
        );
        for (const id of memberIds) {
          const registration = registrations.get(id);
          if (registration === undefined) {
            throw registrationNotFound();
          }
          this.assertAllocatable(
            registration,
            users.get(registration.student_user_id),
            "member_student_registration_ids",
          );
        }
        const submitterId = body.designated_submitter_registration_ids[0];
        if (submitterId === undefined) {
          throw validationError(
            "designated_submitter_registration_ids",
            "Exactly one designated submitter is required (BR-08).",
          );
        }

        const project = await tx.projects.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            project_type: ProjectType.GROUP,
          },
          select: { id: true },
        });
        // Slice 5 Step 1: materialise milestone states (FR-090 gating).
        await materialiseProjectMilestoneStates(tx, {
          institutionId: scope.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          projectId: project.id,
        });
        const group = await tx.project_groups.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            project_id: project.id,
            group_code: body.group_code,
            created_by_coordinator_id: command.actor.userId,
          },
          select: GROUP_SELECT,
        });

        for (const id of memberIds) {
          const registration = registrations.get(id);
          if (registration === undefined) {
            throw registrationNotFound();
          }
          // Member rows are unique per registration: a student removed
          // from an earlier group reactivates/moves that row.
          const existingMember =
            await tx.project_group_members.findUnique({
              where: { student_registration_id: registration.id },
              select: { id: true },
            });
          const memberData = {
            institution_id: scope.institutionId,
            group_id: group.id,
            project_id: project.id,
            student_user_id: registration.student_user_id,
            is_designated_submitter: id === submitterId,
            member_status: "ACTIVE" as const,
            designated_by_coordinator_id: command.actor.userId,
            joined_at: new Date(),
            updated_at: new Date(),
          };
          if (existingMember === null) {
            await tx.project_group_members.create({
              data: {
                ...memberData,
                student_registration_id: registration.id,
              },
            });
          } else {
            await tx.project_group_members.update({
              where: { id: existingMember.id },
              data: memberData,
            });
          }
          await tx.student_project_registrations.update({
            where: { id: registration.id },
            data: {
              arrangement_type: ProjectArrangement.GROUP as project_arrangement_enum,
              cohort_status: StudentCohortStatus.ALLOCATED as student_cohort_status_enum,
              project_id: project.id,
              group_id: group.id,
              updated_at: new Date(),
            },
          });
        }

        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.PROJECT_GROUP_CREATED,
          targetEntityType: "project_groups",
          targetEntityId: group.id,
          projectId: project.id,
          resultingState: {
            group_code: group.group_code,
            project_type: ProjectType.GROUP,
            member_student_registration_ids: [...memberIds],
            designated_submitter_registration_id: submitterId,
            member_count: memberIds.length,
          },
        });

        const institutionName = await this.requireInstitutionName(
          tx,
          scope.institutionId,
        );
        for (const id of memberIds) {
          const registration = registrations.get(id);
          const student =
            registration === undefined
              ? undefined
              : users.get(registration.student_user_id);
          if (student !== undefined) {
            await this.enqueueGroupNotification(tx, {
              scope,
              institutionName,
              eventType: PROJECT_GROUP_ASSIGNMENT_NOTIFICATION_EVENT,
              groupId: group.id,
              groupCode: group.group_code,
              student,
              extra: {},
            });
          }
        }

        return this.serializeGroup(tx, scope.institutionId, group);
      },
    );
  }

  async listGroups(command: ListGroupsCommand): Promise<ListGroupsResult> {
    assertCoordinatorCommand(command);
    const { query } = command;
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const filters: Prisma.project_groupsWhereInput[] = [
          {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
        ];
        if (query.search !== undefined) {
          filters.push({
            group_code: { contains: query.search, mode: "insensitive" },
          });
        }
        if (query.cursor !== undefined) {
          const cursorRow = await tx.project_groups.findFirst({
            where: {
              id: query.cursor,
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
            },
            select: { id: true, group_code: true },
          });
          if (cursorRow === null) {
            throw validationError(
              "cursor",
              "cursor does not reference a group in this scope.",
            );
          }
          filters.push({
            OR: [
              { group_code: { gt: cursorRow.group_code } },
              { group_code: cursorRow.group_code, id: { gt: cursorRow.id } },
            ],
          });
        }
        const rows = await tx.project_groups.findMany({
          where: { AND: filters },
          orderBy: [{ group_code: "asc" }, { id: "asc" }],
          take: query.limit + 1,
          select: GROUP_SELECT,
        });
        const hasMore = rows.length > query.limit;
        const page = hasMore ? rows.slice(0, query.limit) : rows;
        const items = await this.deriveGroups(tx, scope.institutionId, page);
        const last = page.at(-1) ?? null;
        return {
          items,
          next_cursor: hasMore && last !== null ? last.id : null,
          has_more: hasMore,
          limit: query.limit,
        };
      },
    );
  }

  async getGroup(command: GetGroupCommand): Promise<GetGroupResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const group = await this.requireGroupInScope(
          tx,
          scope,
          command.groupId,
        );
        return this.serializeGroup(tx, scope.institutionId, group);
      },
    );
  }

  /**
   * `GET /projects/{project_id}/group` (FR-076): roster for group members,
   * the assigned supervisor and the coordinator of scope, resolved by
   * relationship (SEC-11/SEC-12). An INDIVIDUAL project has no group and
   * reads as 404; IA/PA are denied by PEP classification and again here.
   */
  async getProjectGroup(
    command: GetProjectGroupCommand,
  ): Promise<GetProjectGroupResult> {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "This project is outside your assignment scope (SEC-11, SEC-12).",
      );
    }
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        let coordinatorScope: CoordinatorScope | undefined;
        if (command.actor.activeRole === RoleCode.PROJECT_COORDINATOR) {
          if (command.appointmentId === null) {
            throw new AppError(
              ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
              "Coordinator access requires an appointment-bound scope (BR-03).",
            );
          }
          coordinatorScope = await loadCoordinatorScope(tx, {
            institutionId: command.institutionId,
            appointmentId: command.appointmentId,
            coordinatorUserId: command.actor.userId,
          });
        }
        const access = await loadProjectAccess(tx, {
          institutionId: command.institutionId,
          projectId: command.projectId,
          userId: command.actor.userId,
          activeRole: command.actor.activeRole,
          ...(coordinatorScope !== undefined ? { coordinatorScope } : {}),
        });
        if (access.project.projectType !== ProjectType.GROUP) {
          throw groupNotFound();
        }
        const group = await tx.project_groups.findFirst({
          where: {
            institution_id: command.institutionId,
            project_id: command.projectId,
          },
          select: GROUP_SELECT,
        });
        if (group === null) {
          throw groupNotFound();
        }
        return this.serializeGroup(tx, command.institutionId, group);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Designated submitter (FR-078/FR-080, BR-08, AC-F23-03)
  // -------------------------------------------------------------------------

  async updateGroupSubmitter(
    command: UpdateGroupSubmitterCommand,
  ): Promise<UpdateGroupSubmitterResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const group = await this.requireGroupInScope(
          tx,
          scope,
          command.groupId,
        );
        const newSubmitterId =
          command.body.designated_submitter_registration_ids[0];
        if (newSubmitterId === undefined) {
          throw validationError(
            "designated_submitter_registration_ids",
            "A group must retain exactly one designated submitter (AC-F23-03).",
          );
        }
        const members = await this.loadActiveMembers(
          tx,
          scope.institutionId,
          [group.id],
        );
        const newSubmitter = members.find(
          (member) => member.student_registration_id === newSubmitterId,
        );
        if (newSubmitter === undefined) {
          throw validationError(
            "designated_submitter_registration_ids",
            "The designated submitter must be an active member of this group (BR-08).",
          );
        }
        const currentSubmitter = members.find(
          (member) => member.is_designated_submitter,
        );
        if (
          currentSubmitter?.student_registration_id === newSubmitterId
        ) {
          // Idempotent no-op (F-14 precedent): no audit, no notification.
          return this.serializeGroup(tx, scope.institutionId, group);
        }

        if (currentSubmitter !== undefined) {
          await tx.project_group_members.update({
            where: { id: currentSubmitter.id },
            data: {
              is_designated_submitter: false,
              updated_at: new Date(),
            },
          });
        }
        await tx.project_group_members.update({
          where: { id: newSubmitter.id },
          data: {
            is_designated_submitter: true,
            designated_by_coordinator_id: command.actor.userId,
            updated_at: new Date(),
          },
        });
        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.PROJECT_GROUP_SUBMITTER_UPDATED,
          targetEntityType: "project_groups",
          targetEntityId: group.id,
          projectId: group.project_id,
          previousState: {
            designated_submitter_registration_id:
              currentSubmitter?.student_registration_id ?? null,
          },
          resultingState: {
            designated_submitter_registration_id: newSubmitterId,
          },
        });

        const institutionName = await this.requireInstitutionName(
          tx,
          scope.institutionId,
        );
        const users = await this.loadUsers(tx, scope.institutionId, [
          ...(currentSubmitter !== undefined
            ? [currentSubmitter.student_user_id]
            : []),
          newSubmitter.student_user_id,
        ]);
        const previousStudent =
          currentSubmitter === undefined
            ? undefined
            : users.get(currentSubmitter.student_user_id);
        if (previousStudent !== undefined) {
          await this.enqueueGroupNotification(tx, {
            scope,
            institutionName,
            eventType: PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
            groupId: group.id,
            groupCode: group.group_code,
            student: previousStudent,
            extra: { is_designated_submitter: false },
          });
        }
        const newStudent = users.get(newSubmitter.student_user_id);
        if (newStudent !== undefined) {
          await this.enqueueGroupNotification(tx, {
            scope,
            institutionName,
            eventType: PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
            groupId: group.id,
            groupCode: group.group_code,
            student: newStudent,
            extra: { is_designated_submitter: true },
          });
        }

        return this.serializeGroup(tx, scope.institutionId, group);
      },
    );
  }

  // -------------------------------------------------------------------------
  // Membership adjustment (FR-077, OD-01, AC-F22-03)
  // -------------------------------------------------------------------------

  /**
   * Resolves the submitter consequence of removing/transferring a member:
   * removing the submitter requires a replacement from the remaining
   * active members; naming a replacement otherwise is rejected so the
   * submitter never changes silently.
   */
  private resolveReplacementSubmitter(
    members: MemberRow[],
    leaving: MemberRow,
    replacementId: string | undefined,
  ): MemberRow | null {
    if (!leaving.is_designated_submitter) {
      if (replacementId !== undefined) {
        throw validationError(
          "replacement_submitter_registration_id",
          "replacement_submitter_registration_id is only accepted when the leaving member is the designated submitter.",
        );
      }
      return null;
    }
    if (replacementId === undefined) {
      throw validationError(
        "replacement_submitter_registration_id",
        "Removing the designated submitter requires naming a replacement from the remaining active members; a group must retain exactly one submitter (AC-F23-03).",
      );
    }
    const replacement = members.find(
      (member) =>
        member.student_registration_id === replacementId &&
        member.id !== leaving.id,
    );
    if (replacement === undefined) {
      throw validationError(
        "replacement_submitter_registration_id",
        "The replacement submitter must be another active member of this group (BR-08).",
      );
    }
    return replacement;
  }

  private async applyReplacementSubmitter(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      institutionName: string;
      actor: CoordinatorActor;
      group: ProjectGroupRow;
      replacement: MemberRow | null;
    },
  ): Promise<void> {
    if (input.replacement === null) {
      return;
    }
    await tx.project_group_members.update({
      where: { id: input.replacement.id },
      data: {
        is_designated_submitter: true,
        designated_by_coordinator_id: input.actor.userId,
        updated_at: new Date(),
      },
    });
    const users = await this.loadUsers(tx, input.scope.institutionId, [
      input.replacement.student_user_id,
    ]);
    const student = users.get(input.replacement.student_user_id);
    if (student !== undefined) {
      await this.enqueueGroupNotification(tx, {
        scope: input.scope,
        institutionName: input.institutionName,
        eventType: PROJECT_GROUP_SUBMITTER_NOTIFICATION_EVENT,
        groupId: input.group.id,
        groupCode: input.group.group_code,
        student,
        extra: { is_designated_submitter: true },
      });
    }
  }

  async addGroupMember(
    command: AddGroupMemberCommand,
  ): Promise<AddGroupMemberResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const group = await this.requireGroupInScope(
          tx,
          scope,
          command.groupId,
        );
        await this.assertTopicNotApproved(
          tx,
          scope.institutionId,
          group.project_id,
        );
        const registrationId = command.body.student_registration_id;
        const registrations = await this.requireRegistrationsInScope(
          tx,
          scope,
          [registrationId],
        );
        const registration = registrations.get(registrationId);
        if (registration === undefined) {
          throw registrationNotFound();
        }
        const users = await this.loadUsers(tx, scope.institutionId, [
          registration.student_user_id,
        ]);
        this.assertAllocatable(
          registration,
          users.get(registration.student_user_id),
          "student_registration_id",
        );

        const membersBefore = await this.loadActiveMembers(
          tx,
          scope.institutionId,
          [group.id],
        );
        const existingMember =
          await tx.project_group_members.findUnique({
            where: { student_registration_id: registration.id },
            select: { id: true },
          });
        const memberData = {
          institution_id: scope.institutionId,
          group_id: group.id,
          project_id: group.project_id,
          student_user_id: registration.student_user_id,
          is_designated_submitter: false,
          member_status: "ACTIVE" as const,
          designated_by_coordinator_id: command.actor.userId,
          joined_at: new Date(),
          updated_at: new Date(),
        };
        if (existingMember === null) {
          await tx.project_group_members.create({
            data: { ...memberData, student_registration_id: registration.id },
          });
        } else {
          await tx.project_group_members.update({
            where: { id: existingMember.id },
            data: memberData,
          });
        }
        await tx.student_project_registrations.update({
          where: { id: registration.id },
          data: {
            arrangement_type: ProjectArrangement.GROUP as project_arrangement_enum,
            cohort_status: StudentCohortStatus.ALLOCATED as student_cohort_status_enum,
            project_id: group.project_id,
            group_id: group.id,
            updated_at: new Date(),
          },
        });
        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.PROJECT_GROUP_MEMBERSHIP_ADJUSTED,
          targetEntityType: "project_groups",
          targetEntityId: group.id,
          projectId: group.project_id,
          previousState: {
            member_student_registration_ids: membersBefore.map(
              (member) => member.student_registration_id,
            ),
          },
          resultingState: {
            member_student_registration_ids: [
              ...membersBefore.map(
                (member) => member.student_registration_id,
              ),
              registration.id,
            ],
            added_student_registration_id: registration.id,
          },
          justificationReason: command.body.justification,
        });

        const institutionName = await this.requireInstitutionName(
          tx,
          scope.institutionId,
        );
        const student = users.get(registration.student_user_id);
        if (student !== undefined) {
          await this.enqueueGroupNotification(tx, {
            scope,
            institutionName,
            eventType: PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
            groupId: group.id,
            groupCode: group.group_code,
            student,
            extra: { change_kind: "ADDED" },
          });
        }
        return this.serializeGroup(tx, scope.institutionId, group);
      },
    );
  }

  async removeGroupMember(
    command: RemoveGroupMemberCommand,
  ): Promise<RemoveGroupMemberResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const group = await this.requireGroupInScope(
          tx,
          scope,
          command.groupId,
        );
        await this.assertTopicNotApproved(
          tx,
          scope.institutionId,
          group.project_id,
        );
        const members = await this.loadActiveMembers(
          tx,
          scope.institutionId,
          [group.id],
        );
        const leaving = members.find(
          (member) =>
            member.student_registration_id === command.registrationId,
        );
        if (leaving === undefined) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Group member not found.",
          );
        }
        if (members.length - 1 < 2) {
          throw validationError(
            "registration_id",
            "A group must retain at least 2 active members (BR-07); transfer or dissolve instead of removing below the minimum.",
          );
        }
        const replacement = this.resolveReplacementSubmitter(
          members,
          leaving,
          command.body.replacement_submitter_registration_id,
        );

        await tx.project_group_members.update({
          where: { id: leaving.id },
          data: {
            member_status: "ARCHIVED",
            is_designated_submitter: false,
            updated_at: new Date(),
          },
        });
        await tx.student_project_registrations.update({
          where: { id: leaving.student_registration_id },
          data: {
            arrangement_type: ProjectArrangement.UNASSIGNED as project_arrangement_enum,
            cohort_status: StudentCohortStatus.REGISTERED_AWAITING_TOPIC as student_cohort_status_enum,
            project_id: null,
            group_id: null,
            updated_at: new Date(),
          },
        });
        const institutionName = await this.requireInstitutionName(
          tx,
          scope.institutionId,
        );
        await this.applyReplacementSubmitter(tx, {
          scope,
          institutionName,
          actor: command.actor,
          group,
          replacement,
        });
        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.PROJECT_GROUP_MEMBERSHIP_ADJUSTED,
          targetEntityType: "project_groups",
          targetEntityId: group.id,
          projectId: group.project_id,
          previousState: {
            member_student_registration_ids: members.map(
              (member) => member.student_registration_id,
            ),
            designated_submitter_registration_id:
              members.find((member) => member.is_designated_submitter)
                ?.student_registration_id ?? null,
          },
          resultingState: {
            member_student_registration_ids: members
              .filter((member) => member.id !== leaving.id)
              .map((member) => member.student_registration_id),
            removed_student_registration_id: leaving.student_registration_id,
            designated_submitter_registration_id:
              replacement?.student_registration_id ??
              members.find((member) => member.is_designated_submitter)
                ?.student_registration_id ??
              null,
          },
          justificationReason: command.body.justification,
        });

        const users = await this.loadUsers(tx, scope.institutionId, [
          leaving.student_user_id,
        ]);
        const student = users.get(leaving.student_user_id);
        if (student !== undefined) {
          await this.enqueueGroupNotification(tx, {
            scope,
            institutionName,
            eventType: PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
            groupId: group.id,
            groupCode: group.group_code,
            student,
            extra: { change_kind: "REMOVED" },
          });
        }
        return this.serializeGroup(tx, scope.institutionId, group);
      },
    );
  }

  async transferGroupMember(
    command: TransferGroupMemberCommand,
  ): Promise<TransferGroupMemberResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);
        const source = await this.requireGroupInScope(
          tx,
          scope,
          command.groupId,
        );
        if (command.body.target_group_id === source.id) {
          throw validationError(
            "target_group_id",
            "target_group_id must be a different group in this scope.",
          );
        }
        const target = await this.requireGroupInScope(
          tx,
          scope,
          command.body.target_group_id,
        );
        await this.assertTopicNotApproved(
          tx,
          scope.institutionId,
          source.project_id,
        );
        await this.assertTopicNotApproved(
          tx,
          scope.institutionId,
          target.project_id,
        );
        const sourceMembers = await this.loadActiveMembers(
          tx,
          scope.institutionId,
          [source.id],
        );
        const leaving = sourceMembers.find(
          (member) =>
            member.student_registration_id === command.registrationId,
        );
        if (leaving === undefined) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Group member not found.",
          );
        }
        if (sourceMembers.length - 1 < 2) {
          throw validationError(
            "registration_id",
            "A group must retain at least 2 active members (BR-07); the source group cannot transfer below the minimum.",
          );
        }
        const replacement = this.resolveReplacementSubmitter(
          sourceMembers,
          leaving,
          command.body.replacement_submitter_registration_id,
        );
        const targetMembers = await this.loadActiveMembers(
          tx,
          scope.institutionId,
          [target.id],
        );

        // The member row moves (unique per registration); the student
        // joins the target as a non-submitter — its exactly-one submitter
        // is untouched.
        await tx.project_group_members.update({
          where: { id: leaving.id },
          data: {
            group_id: target.id,
            project_id: target.project_id,
            is_designated_submitter: false,
            designated_by_coordinator_id: command.actor.userId,
            joined_at: new Date(),
            updated_at: new Date(),
          },
        });
        await tx.student_project_registrations.update({
          where: { id: leaving.student_registration_id },
          data: {
            arrangement_type: ProjectArrangement.GROUP as project_arrangement_enum,
            cohort_status: StudentCohortStatus.ALLOCATED as student_cohort_status_enum,
            project_id: target.project_id,
            group_id: target.id,
            updated_at: new Date(),
          },
        });
        const institutionName = await this.requireInstitutionName(
          tx,
          scope.institutionId,
        );
        await this.applyReplacementSubmitter(tx, {
          scope,
          institutionName,
          actor: command.actor,
          group: source,
          replacement,
        });
        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.PROJECT_GROUP_MEMBERSHIP_ADJUSTED,
          targetEntityType: "project_groups",
          targetEntityId: source.id,
          projectId: source.project_id,
          previousState: {
            member_student_registration_ids: sourceMembers.map(
              (member) => member.student_registration_id,
            ),
          },
          resultingState: {
            member_student_registration_ids: sourceMembers
              .filter((member) => member.id !== leaving.id)
              .map((member) => member.student_registration_id),
            transferred_student_registration_id:
              leaving.student_registration_id,
            target_group_id: target.id,
            target_project_id: target.project_id,
          },
          justificationReason: command.body.justification,
        });
        await this.audit(tx, {
          scope,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.PROJECT_GROUP_MEMBERSHIP_ADJUSTED,
          targetEntityType: "project_groups",
          targetEntityId: target.id,
          projectId: target.project_id,
          previousState: {
            member_student_registration_ids: targetMembers.map(
              (member) => member.student_registration_id,
            ),
          },
          resultingState: {
            member_student_registration_ids: [
              ...targetMembers.map(
                (member) => member.student_registration_id,
              ),
              leaving.student_registration_id,
            ],
            transferred_student_registration_id:
              leaving.student_registration_id,
            source_group_id: source.id,
            source_project_id: source.project_id,
          },
          justificationReason: command.body.justification,
        });

        const users = await this.loadUsers(tx, scope.institutionId, [
          leaving.student_user_id,
        ]);
        const student = users.get(leaving.student_user_id);
        if (student !== undefined) {
          await this.enqueueGroupNotification(tx, {
            scope,
            institutionName,
            eventType: PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
            groupId: source.id,
            groupCode: source.group_code,
            student,
            extra: { change_kind: "REMOVED" },
          });
          await this.enqueueGroupNotification(tx, {
            scope,
            institutionName,
            eventType: PROJECT_GROUP_MEMBERSHIP_NOTIFICATION_EVENT,
            groupId: target.id,
            groupCode: target.group_code,
            student,
            extra: { change_kind: "ADDED" },
          });
        }
        return this.serializeGroup(tx, scope.institutionId, source);
      },
    );
  }
}
