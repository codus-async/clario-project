import {
  AssessmentSubmissionStatus,
  RoleCode,
  type AcademicSessionStatus,
  type AllowedFileExtension,
  type ExaminationFinalDocumentDto,
  type ProjectLifecycleStatus,
  type ProjectType,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { serializeDefenceSchedule } from "../coordinator/defence-schedule.serializer.js";
import { loadProjectAccess } from "../coordinator/project-access.js";
import type { AssessmentStructureService } from "./assessment-structure.service.js";
import type { WorkspaceDependencies } from "./document.service.js";
import {
  serializeExaminationPackage,
  serializeExaminerProjectSummary,
  type AssembledExaminerProject,
} from "./examiner-material.serializer.js";
import type {
  GetExaminationPackageCommand,
  GetExaminationPackageResult,
  ListExaminerProjectsCommand,
  ListExaminerProjectsResult,
} from "./examiner-material.types.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Examiner material access (F-50, FR-169–FR-171, SEC-13, BR-17),
 * Slice 6 Step 3.
 *
 * `GET /examiner/projects` lists only projects with an ACTIVE
 * appointment for the session examiner, filterable by session,
 * programme, defence date and the examiner's OWN assessment status
 * (FR-169). `GET /examiner/projects/{id}/package` returns the
 * Examination Package (FR-170): approved title/abstract, roster,
 * the approved final version (FR-107 examination document — null
 * until approval, never an earlier unapproved final version),
 * defence schedule and the examiner-facing rubric subset. Download
 * goes through the F-77 document route, which re-checks the ACTIVE
 * appointment and the approved-final-version identity per request.
 *
 * Blindness (decision 12, FR-171/BR-17): supervisor scores,
 * co-examiner scores, late penalties and supervisory
 * feedback/discussions are never loaded for these surfaces, before
 * or after the examiner submits; the strict shared DTOs pin the
 * serializer output. IA/PA are PEP-denied on the confidential
 * `/examiner` prefix and denied again here by role. An unassigned
 * or removed examiner in the same tenant gets 403
 * OUT_OF_ASSIGNMENT_SCOPE (AC-F48-02/AC-F50-03 — the codebase's
 * relationship-denial code, consistent with former-supervisor
 * handling); a cross-tenant/nonexistent project id is an
 * indistinguishable 404 under RLS. Reads only: no audit/outbox
 * (download attempts are audited by F-77, FR-268).
 */
export class ExaminerMaterialService {
  private readonly deps: WorkspaceDependencies;
  private readonly assessmentStructureService: AssessmentStructureService;

  constructor(options: {
    dependencies: WorkspaceDependencies;
    assessmentStructureService: AssessmentStructureService;
  }) {
    this.deps = options.dependencies;
    this.assessmentStructureService = options.assessmentStructureService;
  }

  private assertExaminerCommand(command: WorkspaceCommandBase): void {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      command.actor.activeRole !== RoleCode.PROJECT_EXAMINER
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Examiner material routes require an active PROJECT_EXAMINER role in the session's own tenant (SEC-13).",
      );
    }
  }

  /** `GET /examiner/projects` (FR-169). */
  async listProjects(
    command: ListExaminerProjectsCommand,
  ): Promise<ListExaminerProjectsResult> {
    this.assertExaminerCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const appointments = await tx.examiner_appointments.findMany({
          where: {
            institution_id: command.institutionId,
            examiner_user_id: command.actor.userId,
            status: "ACTIVE",
          },
          select: { id: true, project_id: true, appointed_at: true },
          orderBy: [{ appointed_at: "asc" }, { id: "asc" }],
        });
        const assembled = await this.assembleProjects(
          tx,
          command.institutionId,
          appointments,
        );
        const query = command.query;
        const filtered = assembled
          .filter(
            (project) =>
              (query.programme_id === undefined ||
                project.programmeId === query.programme_id) &&
              (query.academic_session_id === undefined ||
                project.academicSessionId === query.academic_session_id) &&
              (query.defence_date === undefined ||
                project.defenceSchedule?.defence_date === query.defence_date) &&
              (query.assessment_status === undefined ||
                project.assessmentStatus === query.assessment_status),
          )
          .sort((a, b) => {
            const aStart = a.defenceSchedule?.start_time_utc;
            const bStart = b.defenceSchedule?.start_time_utc;
            if (aStart !== undefined && bStart !== undefined) {
              const diff = Date.parse(aStart) - Date.parse(bStart);
              if (diff !== 0) return diff;
            } else if (aStart !== undefined) {
              return -1;
            } else if (bStart !== undefined) {
              return 1;
            }
            const appointedDiff =
              a.appointedAt.getTime() - b.appointedAt.getTime();
            if (appointedDiff !== 0) return appointedDiff;
            return a.projectId.localeCompare(b.projectId);
          });

        let startIndex = 0;
        if (query.cursor !== undefined) {
          const cursorIndex = filtered.findIndex(
            (project) => project.projectId === query.cursor,
          );
          if (cursorIndex === -1) {
            throw new AppError(
              ERROR_CODES.VALIDATION_ERROR,
              "cursor does not reference a project in this list.",
              [
                {
                  field: "cursor",
                  message: "cursor does not reference a project in this list.",
                },
              ],
            );
          }
          startIndex = cursorIndex + 1;
        }
        const page = filtered.slice(startIndex, startIndex + query.limit);
        const hasMore = startIndex + query.limit < filtered.length;
        return {
          items: page.map(serializeExaminerProjectSummary),
          next_cursor: hasMore
            ? (page[page.length - 1]?.projectId ?? null)
            : null,
          has_more: hasMore,
          limit: query.limit,
          total_assigned_projects: assembled.length,
        };
      },
    );
  }

  /** `GET /examiner/projects/{project_id}/package` (FR-170/FR-171). */
  async getPackage(
    command: GetExaminationPackageCommand,
  ): Promise<GetExaminationPackageResult> {
    this.assertExaminerCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        // Relationship first (SEC-13): unassigned/removed examiner
        // 403, cross-tenant/nonexistent 404, BR-16 backstop inside.
        const access = await loadProjectAccess(tx, {
          institutionId: command.institutionId,
          projectId: command.projectId,
          userId: command.actor.userId,
          activeRole: command.actor.activeRole,
          includeExaminer: true,
        });
        const appointment = await tx.examiner_appointments.findFirst({
          where: {
            id: access.examinerAppointmentId ?? "",
            institution_id: command.institutionId,
            project_id: command.projectId,
            examiner_user_id: command.actor.userId,
            status: "ACTIVE",
          },
          select: { id: true, project_id: true, appointed_at: true },
        });
        if (appointment === null) {
          throw new AppError(
            ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
            "This project is outside your assignment scope (SEC-13).",
          );
        }
        const [assembled] = await this.assembleProjects(
          tx,
          command.institutionId,
          [appointment],
        );
        if (assembled === undefined) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Project not found.",
          );
        }
        const structure =
          await this.assessmentStructureService.getExaminerStructure(tx, {
            institutionId: command.institutionId,
            programmeId: assembled.programmeId,
            academicSessionId: assembled.academicSessionId,
          });
        return serializeExaminationPackage(assembled, structure);
      },
    );
  }

  /**
   * Batch-assembles assigned projects. Deliberately never selects
   * supervisor/examiner assessment scores, penalties, discussions
   * or intermediate versions (BR-17) — only the examiner's own
   * assessment STATUS and the approved final version identity.
   */
  private async assembleProjects(
    tx: Tx,
    institutionId: string,
    appointments: readonly {
      id: string;
      project_id: string;
      appointed_at: Date;
    }[],
  ): Promise<AssembledExaminerProject[]> {
    if (appointments.length === 0) return [];
    const projectIds = appointments.map((a) => a.project_id);

    const projects = await tx.projects.findMany({
      where: { institution_id: institutionId, id: { in: projectIds } },
      select: {
        id: true,
        programme_id: true,
        academic_session_id: true,
        project_type: true,
        approved_topic_title: true,
        lifecycle_status: true,
      },
    });
    const programmeIds = [...new Set(projects.map((p) => p.programme_id))];
    const sessionIds = [
      ...new Set(projects.map((p) => p.academic_session_id)),
    ];

    const [
      institution,
      programmes,
      sessions,
      registrations,
      members,
      groups,
      defenceSchedules,
      ownAssessments,
      approvedProposals,
      finalMilestones,
    ] = await Promise.all([
      tx.institutions.findFirst({
        where: { id: institutionId },
        select: { timezone_iana: true },
      }),
      tx.programmes.findMany({
        where: { institution_id: institutionId, id: { in: programmeIds } },
        select: { id: true, name: true, code: true },
      }),
      tx.academic_sessions.findMany({
        where: { institution_id: institutionId, id: { in: sessionIds } },
        select: { id: true, session_label: true, status: true },
      }),
      tx.student_project_registrations.findMany({
        where: { institution_id: institutionId, project_id: { in: projectIds } },
        select: {
          id: true,
          project_id: true,
          student_user_id: true,
          matriculation_number: true,
        },
      }),
      tx.project_group_members.findMany({
        where: {
          institution_id: institutionId,
          project_id: { in: projectIds },
          member_status: "ACTIVE",
        },
        select: {
          project_id: true,
          student_registration_id: true,
          is_designated_submitter: true,
        },
      }),
      tx.project_groups.findMany({
        where: { institution_id: institutionId, project_id: { in: projectIds } },
        select: { id: true, project_id: true, group_code: true },
      }),
      tx.defence_schedules.findMany({
        where: { institution_id: institutionId, project_id: { in: projectIds } },
        select: {
          id: true,
          project_id: true,
          panel_id: true,
          defence_date: true,
          start_time_utc: true,
          end_time_utc: true,
          venue_location: true,
          instructions_notes: true,
          status: true,
          created_at: true,
          updated_at: true,
        },
      }),
      tx.examiner_assessments.findMany({
        where: {
          institution_id: institutionId,
          examiner_appointment_id: { in: appointments.map((a) => a.id) },
        },
        select: { examiner_appointment_id: true, status: true },
      }),
      tx.topic_proposals.findMany({
        where: {
          institution_id: institutionId,
          project_id: { in: projectIds },
          status: "APPROVED",
        },
        orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
        select: { project_id: true, problem_statement: true },
      }),
      tx.programme_milestones.findMany({
        where: {
          institution_id: institutionId,
          programme_id: { in: programmeIds },
          academic_session_id: { in: sessionIds },
          milestone_type: "FINAL_SUBMISSION",
        },
        select: { id: true, programme_id: true, academic_session_id: true },
      }),
    ]);

    // Approved final version per project (FR-107): FINAL_SUBMISSION
    // milestone state -> approved_version_id -> version -> object.
    const finalMilestoneByScope = new Map(
      finalMilestones.map((m) => [
        `${m.programme_id}:${m.academic_session_id}`,
        m.id,
      ]),
    );
    const finalStates =
      finalMilestones.length === 0
        ? []
        : await tx.project_milestone_states.findMany({
            where: {
              institution_id: institutionId,
              project_id: { in: projectIds },
              milestone_id: { in: finalMilestones.map((m) => m.id) },
            },
            select: {
              project_id: true,
              milestone_id: true,
              approved_version_id: true,
              approved_at: true,
            },
          });
    const approvedVersionIds = finalStates
      .map((s) => s.approved_version_id)
      .filter((id): id is string => id !== null);
    const approvedVersions =
      approvedVersionIds.length === 0
        ? []
        : await tx.submission_versions.findMany({
            where: {
              institution_id: institutionId,
              id: { in: approvedVersionIds },
              review_decision: "APPROVED",
            },
            select: {
              id: true,
              project_id: true,
              milestone_id: true,
              version_number: true,
              storage_object_id: true,
              server_receipt_at: true,
            },
          });
    const storageObjects =
      approvedVersions.length === 0
        ? []
        : await tx.storage_objects.findMany({
            where: {
              institution_id: institutionId,
              id: { in: approvedVersions.map((v) => v.storage_object_id) },
              document_category: "FINAL_PROJECT_SUBMISSION",
              malware_scan_status: "CLEAN",
            },
            select: {
              id: true,
              sanitized_file_name: true,
              validated_extension: true,
              validated_mime_type: true,
              file_size_bytes: true,
            },
          });

    const studentUsers =
      registrations.length === 0
        ? []
        : await tx.users.findMany({
            where: {
              institution_id: institutionId,
              id: { in: registrations.map((r) => r.student_user_id) },
            },
            select: { id: true, full_name: true },
          });

    const timezone = institution?.timezone_iana ?? "Africa/Lagos";
    const projectById = new Map(projects.map((p) => [p.id, p]));
    const programmeById = new Map(programmes.map((p) => [p.id, p]));
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const groupByProject = new Map(groups.map((g) => [g.project_id, g]));
    const defenceByProject = new Map(
      defenceSchedules.map((d) => [d.project_id, d]),
    );
    const ownStatusByAppointment = new Map(
      ownAssessments.map((a) => [a.examiner_appointment_id, a.status]),
    );
    const userById = new Map(studentUsers.map((u) => [u.id, u]));
    const objectById = new Map(storageObjects.map((o) => [o.id, o]));
    const versionById = new Map(approvedVersions.map((v) => [v.id, v]));

    const abstractByProject = new Map<string, string>();
    for (const proposal of approvedProposals) {
      if (!abstractByProject.has(proposal.project_id)) {
        abstractByProject.set(proposal.project_id, proposal.problem_statement);
      }
    }

    const finalDocumentByProject = new Map<
      string,
      ExaminationFinalDocumentDto
    >();
    for (const project of projects) {
      const finalMilestoneId = finalMilestoneByScope.get(
        `${project.programme_id}:${project.academic_session_id}`,
      );
      if (finalMilestoneId === undefined) continue;
      const state = finalStates.find(
        (s) =>
          s.project_id === project.id && s.milestone_id === finalMilestoneId,
      );
      if (state?.approved_version_id == null) continue;
      const version = versionById.get(state.approved_version_id);
      if (
        version === undefined ||
        version.project_id !== project.id ||
        version.milestone_id !== finalMilestoneId
      ) {
        continue;
      }
      const object = objectById.get(version.storage_object_id);
      if (object === undefined) continue;
      finalDocumentByProject.set(project.id, {
        submission_version_id: version.id,
        storage_object_id: object.id,
        version_number: version.version_number,
        file_name: object.sanitized_file_name,
        validated_extension:
          object.validated_extension as AllowedFileExtension,
        validated_mime_type: object.validated_mime_type,
        file_size_bytes: Number(object.file_size_bytes),
        server_receipt_at: version.server_receipt_at.toISOString(),
        approved_at: state.approved_at?.toISOString() ?? null,
        download_path: `/api/v1/documents/${object.id}/download`,
      });
    }

    const assembled: AssembledExaminerProject[] = [];
    for (const appointment of appointments) {
      const project = projectById.get(appointment.project_id);
      if (project === undefined) continue;
      const programme = programmeById.get(project.programme_id);
      const session = sessionById.get(project.academic_session_id);
      if (programme === undefined || session === undefined) continue;
      const isGroup = project.project_type === "GROUP";
      const projectMembers = members.filter(
        (m) => m.project_id === project.id,
      );
      const memberByRegistration = new Map(
        projectMembers.map((m) => [m.student_registration_id, m]),
      );
      const students = registrations
        .filter(
          (r) =>
            r.project_id === project.id &&
            (!isGroup || memberByRegistration.has(r.id)),
        )
        .sort((a, b) =>
          a.matriculation_number.localeCompare(b.matriculation_number),
        )
        .map((registration) => ({
          student_registration_id: registration.id,
          student_user_id: registration.student_user_id,
          full_name:
            userById.get(registration.student_user_id)?.full_name ??
            "Unknown student",
          matriculation_number: registration.matriculation_number,
          is_designated_submitter:
            memberByRegistration.get(registration.id)
              ?.is_designated_submitter ?? false,
        }));
      const group = groupByProject.get(project.id) ?? null;
      const defence = defenceByProject.get(project.id) ?? null;
      assembled.push({
        appointmentId: appointment.id,
        appointedAt: appointment.appointed_at,
        projectId: project.id,
        projectType: project.project_type as ProjectType,
        approvedTopicTitle: project.approved_topic_title,
        abstract: abstractByProject.get(project.id) ?? null,
        programmeId: programme.id,
        programmeName: programme.name,
        programmeCode: programme.code,
        academicSessionId: session.id,
        academicSessionLabel: session.session_label,
        academicSessionStatus: session.status as AcademicSessionStatus,
        lifecycleStatus: project.lifecycle_status as ProjectLifecycleStatus,
        groupId: isGroup ? (group?.id ?? null) : null,
        groupCode: isGroup ? (group?.group_code ?? null) : null,
        students,
        defenceSchedule:
          defence === null
            ? null
            : serializeDefenceSchedule(defence, timezone),
        assessmentStatus: (ownStatusByAppointment.get(appointment.id) ??
          AssessmentSubmissionStatus.PENDING) as AssessmentSubmissionStatus,
        finalDocument: finalDocumentByProject.get(project.id) ?? null,
      });
    }
    return assembled;
  }
}
