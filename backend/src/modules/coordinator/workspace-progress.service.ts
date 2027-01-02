import {
  ExtensionRequestStatus,
  ProjectMilestoneState,
  ReviewDecision,
  RoleCode,
  TopicProposalStatus,
  type AcademicSessionStatus,
  type AllowedFileExtension,
  type MilestoneType,
  type PendingAction,
  type ProjectLifecycleStatus,
  type ProjectType,
  type SupervisorEligibilityStatus,
  type TopicStatusOrNone,
  type UserAccountStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import {
  assertCoordinatorCommand,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type { CoordinatorDependencies } from "./deps.js";
import { loadProjectAccess } from "./project-access.js";
import { serializeDefenceSchedule } from "./defence-schedule.serializer.js";
import type {
  CoordinatorProgressMonitoringCommand,
  CoordinatorProgressMonitoringResult,
  GetProjectWorkspaceCommand,
  GetProjectWorkspaceResult,
  ListSupervisorDashboardProjectsCommand,
  ListSupervisorDashboardProjectsResult,
} from "./workspace-progress.types.js";
import {
  deriveDeadlineIndicator,
  emptyStateCounts,
  emptyTopicStatusCounts,
  formatDeadlineDisplay,
  isOpenExtensionStatus,
  type CoordinatorMilestoneAggregateWire,
  type MilestoneProgressWire,
  type ProgressSummaryWire,
  type ProjectProgressSummaryWire,
  type WorkspaceStudentWire,
  type WorkspaceSupervisorWire,
} from "./workspace-progress.serializer.js";

type Tx = Prisma.TransactionClient;

/**
 * F-28/F-31/F-36/F-38 workspace + progress read models (Slice 5
 * Step 2, FR-086–FR-101, FR-119–FR-128). Read-only: no audit/outbox
 * writes (reads are not mutations; PEP denials are audited upstream).
 *
 * Access is by relationship, never role alone (SEC-11/SEC-12):
 * workspace resolves through `loadProjectAccess` (owner / active group
 * member / designated submitter / assigned supervisor via ACTIVE
 * history / coordinator-of-scope), so a former supervisor loses access
 * the moment reassignment flips history (AC-F27-01) and cross-student /
 * cross-group reads deny 403 (AC-F28-03/AC-F36-02). The supervisor
 * dashboard lists ACTIVE-history assignments only; coordinator
 * monitoring is appointment-scoped (BR-03) and metadata-only
 * (approved decision 6: states/counts/timestamps/names/matriculation —
 * no topic titles, filenames, notes or feedback text). IA/PA are denied
 * by PEP classification on every surface and again here by role checks.
 *
 * Progress is authoritative from `project_milestone_states` (FR-098);
 * overdue/due-soon are derived on read from the effective deadline
 * (72h due-soon, decision 9) so reads stay correct before the Step 8
 * scheduler sets flags. Shared working drafts are counted in the group
 * ledger but never count as formal submission (FR-127/AC-F38-02).
 * Defence schedule is live (F-49, venue/instructions redacted for the
 * coordinator variant); published result present-but-null until that
 * slice; no other member's individual scores serialise (FR-121).
 * Cohort-scale in-memory filtering/pagination, as topic monitoring.
 */

type PendingExtensionMode = "OPEN" | "SUPERVISOR" | "COORDINATOR";

interface AssembleOptions {
  metadataOnly: boolean;
  includeMilestoneDescription: boolean;
  pendingExtensionMode: PendingExtensionMode;
  now: Date;
}

interface AssembledProject {
  summary: ProjectProgressSummaryWire;
  institutionTimezone: string;
  projectGuidelinesMarkdown: string | null;
  topicDetail: {
    latestProposalId: string | null;
    latestIterationNumber: number | null;
    proposedTitle: string | null;
    submittedAt: string | null;
    reviewedAt: string | null;
  };
  supervisor: WorkspaceSupervisorWire | null;
  designatedSubmitterRegistrationId: string | null;
}

function scopeDenied(detail: string): AppError {
  return new AppError(ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE, detail);
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function paginate<T extends { project_id: string }>(
  items: T[],
  cursor: string | undefined,
  limit: number,
): { page: T[]; nextCursor: string | null; hasMore: boolean } {
  let startIndex = 0;
  if (cursor !== undefined) {
    const cursorIndex = items.findIndex((item) => item.project_id === cursor);
    if (cursorIndex === -1) {
      throw validationError(
        "cursor",
        "cursor does not reference a project in this list.",
      );
    }
    startIndex = cursorIndex + 1;
  }
  const page = items.slice(startIndex, startIndex + limit);
  const hasMore = startIndex + page.length < items.length;
  const last = page.at(-1) ?? null;
  return {
    page,
    nextCursor: hasMore && last !== null ? last.project_id : null,
    hasMore,
  };
}

function matchesSearch(
  summary: ProjectProgressSummaryWire,
  search: string | undefined,
): boolean {
  if (search === undefined) return true;
  const needle = search.toLowerCase();
  const haystacks: (string | null)[] = [
    summary.group_code,
    summary.programme_name,
    summary.programme_code,
    summary.academic_session_label,
    summary.assigned_supervisor_name,
    summary.approved_topic_title,
    ...summary.students.flatMap((s) => [s.full_name, s.matriculation_number]),
  ];
  return haystacks.some(
    (value) => value !== null && value.toLowerCase().includes(needle),
  );
}

function matchesMilestoneFilters(
  summary: ProjectProgressSummaryWire,
  filters: {
    milestoneId?: string;
    milestoneSequence?: number;
    progressState?: ProjectMilestoneState;
    overdue?: boolean;
  },
): boolean {
  const scoped = summary.milestones.filter(
    (m) =>
      (filters.milestoneId === undefined ||
        m.milestone_id === filters.milestoneId) &&
      (filters.milestoneSequence === undefined ||
        m.sequence_number === filters.milestoneSequence),
  );
  if (
    (filters.milestoneId !== undefined ||
      filters.milestoneSequence !== undefined) &&
    scoped.length === 0
  ) {
    return false;
  }
  if (
    filters.progressState !== undefined &&
    !scoped.some((m) => m.state === filters.progressState)
  ) {
    return false;
  }
  if (filters.overdue !== undefined) {
    const anyOverdue = scoped.some((m) => m.is_overdue);
    if (anyOverdue !== filters.overdue) return false;
  }
  return true;
}

export interface WorkspaceProgressServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class WorkspaceProgressService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: WorkspaceProgressServiceDeps) {
    this.deps = deps.dependencies;
  }

  private assertTenant(command: {
    institutionId: string;
    tenantContext: {
      institutionId: string | null;
      isPlatformAdmin: boolean;
    };
  }): void {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId
    ) {
      throw scopeDenied(
        "Workspace routes operate on the session's own tenant only (BR-01).",
      );
    }
  }

  /** Batch-assembles progress summaries for the given projects. */
  private async assembleProjects(
    tx: Tx,
    institutionId: string,
    projectIds: string[],
    options: AssembleOptions,
  ): Promise<AssembledProject[]> {
    if (projectIds.length === 0) return [];
    const projects = await tx.projects.findMany({
      where: { institution_id: institutionId, id: { in: projectIds } },
      select: {
        id: true,
        programme_id: true,
        academic_session_id: true,
        project_type: true,
        approved_topic_title: true,
        lifecycle_status: true,
        updated_at: true,
      },
    });
    const foundIds = projects.map((p) => p.id);
    if (foundIds.length === 0) return [];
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
      assignments,
      proposals,
      milestones,
      states,
      versions,
      extensions,
      sharedDocs,
    ] = await Promise.all([
      tx.institutions.findUnique({
        where: { id: institutionId },
        select: { timezone_iana: true },
      }),
      tx.programmes.findMany({
        where: { institution_id: institutionId, id: { in: programmeIds } },
        select: {
          id: true,
          name: true,
          code: true,
          project_guidelines_markdown: true,
        },
      }),
      tx.academic_sessions.findMany({
        where: { institution_id: institutionId, id: { in: sessionIds } },
        select: { id: true, session_label: true, status: true },
      }),
      tx.student_project_registrations.findMany({
        where: { institution_id: institutionId, project_id: { in: foundIds } },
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
          project_id: { in: foundIds },
          member_status: "ACTIVE",
        },
        select: {
          project_id: true,
          student_registration_id: true,
          is_designated_submitter: true,
        },
      }),
      tx.project_groups.findMany({
        where: { institution_id: institutionId, project_id: { in: foundIds } },
        select: { id: true, project_id: true, group_code: true },
      }),
      tx.project_supervision_history.findMany({
        where: {
          institution_id: institutionId,
          project_id: { in: foundIds },
          assignment_status: "ACTIVE",
        },
        select: {
          project_id: true,
          supervisor_user_id: true,
          supervisor_record_id: true,
          assigned_at: true,
        },
      }),
      tx.topic_proposals.findMany({
        where: { institution_id: institutionId, project_id: { in: foundIds } },
        orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
        select: {
          id: true,
          project_id: true,
          iteration_number: true,
          proposed_title: true,
          status: true,
          submitted_at: true,
          reviewed_at: true,
        },
      }),
      tx.programme_milestones.findMany({
        where: {
          institution_id: institutionId,
          programme_id: { in: programmeIds },
          academic_session_id: { in: sessionIds },
        },
        orderBy: { sequence_number: "asc" },
        select: {
          id: true,
          programme_id: true,
          academic_session_id: true,
          sequence_number: true,
          title: true,
          milestone_type: true,
          description_and_requirements: true,
          permitted_extensions: true,
          programme_deadline_utc: true,
        },
      }),
      tx.project_milestone_states.findMany({
        where: { institution_id: institutionId, project_id: { in: foundIds } },
        select: {
          project_id: true,
          milestone_id: true,
          progress_state: true,
          effective_deadline_utc: true,
          latest_version_number: true,
          approved_version_id: true,
          approved_at: true,
          updated_at: true,
        },
      }),
      tx.submission_versions.findMany({
        where: { institution_id: institutionId, project_id: { in: foundIds } },
        orderBy: { version_number: "desc" },
        select: {
          id: true,
          project_id: true,
          milestone_id: true,
          version_number: true,
          storage_object_id: true,
          submitted_by_user_id: true,
          submission_notes: true,
          revision_summary_note: true,
          server_receipt_at: true,
          is_late: true,
          late_duration_minutes: true,
          late_duration_days_ceil: true,
          review_decision: true,
          reviewed_by_supervisor_id: true,
          reviewed_at: true,
        },
      }),
      tx.deadline_extension_requests.findMany({
        where: { institution_id: institutionId, project_id: { in: foundIds } },
        select: { project_id: true, status: true, requested_at: true },
      }),
      tx.shared_group_documents.findMany({
        where: {
          institution_id: institutionId,
          project_id: { in: foundIds },
          status: "ACTIVE",
        },
        orderBy: { updated_at: "desc" },
        select: {
          id: true,
          project_id: true,
          document_title: true,
          target_milestone_id: true,
          current_revision_number: true,
          latest_storage_object_id: true,
          last_uploaded_by_user_id: true,
          updated_at: true,
        },
      }),
    ]);

    const timezone = institution?.timezone_iana ?? "Africa/Lagos";
    const supervisorRecordIds = assignments.map((a) => a.supervisor_record_id);
    const storageObjectIds = [
      ...versions.map((v) => v.storage_object_id),
      ...sharedDocs.map((d) => d.latest_storage_object_id),
    ];
    const [supervisorRecords, storageObjects] = await Promise.all([
      supervisorRecordIds.length > 0
        ? tx.supervisor_records.findMany({
            where: {
              institution_id: institutionId,
              id: { in: supervisorRecordIds },
            },
            select: {
              id: true,
              academic_title: true,
              eligibility_status: true,
            },
          })
        : Promise.resolve([]),
      storageObjectIds.length > 0 && !options.metadataOnly
        ? tx.storage_objects.findMany({
            where: {
              institution_id: institutionId,
              id: { in: storageObjectIds },
            },
            select: { id: true, sanitized_file_name: true },
          })
        : Promise.resolve([]),
    ]);

    const userIds = [
      ...new Set([
        ...registrations.map((r) => r.student_user_id),
        ...assignments.map((a) => a.supervisor_user_id),
        ...versions.map((v) => v.submitted_by_user_id),
        ...sharedDocs.map((d) => d.last_uploaded_by_user_id),
      ]),
    ];
    const users =
      userIds.length > 0
        ? await tx.users.findMany({
            where: { institution_id: institutionId, id: { in: userIds } },
            select: {
              id: true,
              full_name: true,
              email: true,
              account_status: true,
            },
          })
        : [];
    const userById = new Map(users.map((u) => [u.id, u]));
    const programmeById = new Map(programmes.map((p) => [p.id, p]));
    const sessionById = new Map(sessions.map((s) => [s.id, s]));
    const groupByProject = new Map(groups.map((g) => [g.project_id, g]));
    const assignmentByProject = new Map(
      assignments.map((a) => [a.project_id, a]),
    );
    const recordById = new Map(supervisorRecords.map((r) => [r.id, r]));
    const fileNameByObjectId = new Map(
      storageObjects.map((o) => [o.id, o.sanitized_file_name]),
    );

    const byProject = <T extends { project_id: string | null }>(
      rows: T[],
    ): Map<string, T[]> => {
      const map = new Map<string, T[]>();
      for (const row of rows) {
        if (row.project_id === null) continue;
        const list = map.get(row.project_id) ?? [];
        list.push(row);
        map.set(row.project_id, list);
      }
      return map;
    };
    const registrationsByProject = byProject(registrations);
    const membersByProject = byProject(members);
    const proposalsByProject = byProject(proposals);
    const statesByProject = byProject(states);
    const versionsByProject = byProject(versions);
    const extensionsByProject = byProject(extensions);
    const sharedByProject = byProject(sharedDocs);

    return projects.map((project) => {
      const programme = programmeById.get(project.programme_id);
      const session = sessionById.get(project.academic_session_id);
      const group = groupByProject.get(project.id) ?? null;
      const projectMembers = membersByProject.get(project.id) ?? [];
      const memberByRegistration = new Map(
        projectMembers.map((m) => [m.student_registration_id, m]),
      );
      const isGroup = project.project_type === "GROUP";
      const rosterRegistrations = (
        registrationsByProject.get(project.id) ?? []
      )
        .filter(
          (r) => !isGroup || memberByRegistration.has(r.id),
        )
        .sort((a, b) =>
          a.matriculation_number.localeCompare(b.matriculation_number),
        );
      const students: WorkspaceStudentWire[] = rosterRegistrations.map(
        (registration) => {
          const user = userById.get(registration.student_user_id);
          return {
            student_registration_id: registration.id,
            student_user_id: registration.student_user_id,
            full_name: user?.full_name ?? "Unknown student",
            email: options.metadataOnly ? null : (user?.email ?? null),
            matriculation_number: registration.matriculation_number,
            student_account_status: (user?.account_status ??
              "ACTIVE") as UserAccountStatus,
            is_designated_submitter:
              memberByRegistration.get(registration.id)
                ?.is_designated_submitter ?? false,
          };
        },
      );
      const designated = students.find((s) => s.is_designated_submitter);

      const assignment = assignmentByProject.get(project.id) ?? null;
      const supervisorUser =
        assignment === null
          ? undefined
          : userById.get(assignment.supervisor_user_id);
      const supervisorRecord =
        assignment === null
          ? undefined
          : recordById.get(assignment.supervisor_record_id);
      const supervisor: WorkspaceSupervisorWire | null =
        assignment === null
          ? null
          : {
              supervisor_user_id: assignment.supervisor_user_id,
              supervisor_record_id: assignment.supervisor_record_id,
              full_name: supervisorUser?.full_name ?? "Unknown supervisor",
              academic_title: supervisorRecord?.academic_title ?? null,
              eligibility_status:
                (supervisorRecord?.eligibility_status as
                  | SupervisorEligibilityStatus
                  | undefined) ?? null,
              assigned_at: assignment.assigned_at.toISOString(),
            };

      const latestProposal =
        (proposalsByProject.get(project.id) ?? [])[0] ?? null;
      const topicStatus: TopicStatusOrNone =
        latestProposal === null
          ? "NO_TOPIC_PROPOSED"
          : (latestProposal.status as TopicStatusOrNone);

      const projectMilestones = milestones.filter(
        (m) =>
          m.programme_id === project.programme_id &&
          m.academic_session_id === project.academic_session_id,
      );
      const stateByMilestone = new Map(
        (statesByProject.get(project.id) ?? []).map((s) => [
          s.milestone_id,
          s,
        ]),
      );
      const projectVersions = versionsByProject.get(project.id) ?? [];
      const projectShared = sharedByProject.get(project.id) ?? [];

      const milestoneWires: MilestoneProgressWire[] = projectMilestones.map(
        (milestone) => {
          const state = stateByMilestone.get(milestone.id) ?? null;
          const progressState = (state?.progress_state ??
            ProjectMilestoneState.LOCKED) as ProjectMilestoneState;
          const effectiveDeadline =
            state?.effective_deadline_utc ?? milestone.programme_deadline_utc;
          const milestoneVersions = projectVersions.filter(
            (v) => v.milestone_id === milestone.id,
          );
          const latestVersion = milestoneVersions[0] ?? null;
          const derived = deriveDeadlineIndicator({
            state: progressState,
            effectiveDeadlineUtc: effectiveDeadline,
            now: options.now,
            latestVersionIsLate: latestVersion?.is_late ?? null,
          });
          const milestoneShared = projectShared.filter(
            (d) => d.target_milestone_id === milestone.id,
          );
          const latestShared = milestoneShared[0] ?? null;
          return {
            milestone_id: milestone.id,
            sequence_number: milestone.sequence_number,
            title: milestone.title,
            milestone_type: milestone.milestone_type as MilestoneType,
            description_and_requirements: options.includeMilestoneDescription
              ? milestone.description_and_requirements
              : null,
            permitted_extensions:
              milestone.permitted_extensions as AllowedFileExtension[],
            programme_deadline_utc:
              milestone.programme_deadline_utc.toISOString(),
            effective_deadline_utc: effectiveDeadline.toISOString(),
            institution_timezone: timezone,
            deadline_display: formatDeadlineDisplay(
              effectiveDeadline,
              timezone,
            ),
            state: progressState,
            deadline_indicator: derived.indicator,
            is_overdue: derived.isOverdue,
            is_due_soon: derived.isDueSoon,
            version_count: milestoneVersions.length,
            latest_version_number: Math.max(
              state?.latest_version_number ?? 0,
              latestVersion?.version_number ?? 0,
            ),
            latest_version:
              latestVersion === null
                ? null
                : {
                    submission_version_id: latestVersion.id,
                    version_number: latestVersion.version_number,
                    submitted_by_user_id: latestVersion.submitted_by_user_id,
                    submitted_by_name:
                      userById.get(latestVersion.submitted_by_user_id)
                        ?.full_name ?? null,
                    server_receipt_at:
                      latestVersion.server_receipt_at.toISOString(),
                    is_late: latestVersion.is_late,
                    late_duration_minutes: latestVersion.late_duration_minutes,
                    late_duration_days_ceil:
                      latestVersion.late_duration_days_ceil,
                    review_decision:
                      latestVersion.review_decision as ReviewDecision,
                    reviewed_by_supervisor_id:
                      latestVersion.reviewed_by_supervisor_id,
                    reviewed_at:
                      latestVersion.reviewed_at?.toISOString() ?? null,
                    file_name: options.metadataOnly
                      ? null
                      : (fileNameByObjectId.get(
                          latestVersion.storage_object_id,
                        ) ?? null),
                    download_path: options.metadataOnly
                      ? null
                      : `/api/v1/documents/${latestVersion.storage_object_id}/download`,
                    submission_notes: options.metadataOnly
                      ? null
                      : latestVersion.submission_notes,
                    revision_summary_note: options.metadataOnly
                      ? null
                      : latestVersion.revision_summary_note,
                  },
            approved_version_id: state?.approved_version_id ?? null,
            approved_at: state?.approved_at?.toISOString() ?? null,
            formal_submission_status:
              latestVersion === null
                ? "NOT_YET_FORMALLY_SUBMITTED"
                : progressState,
            shared_drafts: {
              shared_document_count: milestoneShared.length,
              latest_updated_at:
                latestShared?.updated_at.toISOString() ?? null,
              latest:
                latestShared === null || options.metadataOnly
                  ? null
                  : {
                      shared_document_id: latestShared.id,
                      document_title: latestShared.document_title,
                      current_revision_number:
                        latestShared.current_revision_number,
                      target_milestone_id: latestShared.target_milestone_id,
                      last_uploaded_by_user_id:
                        latestShared.last_uploaded_by_user_id,
                      last_uploaded_by_name:
                        userById.get(latestShared.last_uploaded_by_user_id)
                          ?.full_name ?? null,
                      updated_at: latestShared.updated_at.toISOString(),
                      file_name:
                        fileNameByObjectId.get(
                          latestShared.latest_storage_object_id,
                        ) ?? null,
                      download_path: `/api/v1/documents/${latestShared.latest_storage_object_id}/download`,
                    },
            },
          };
        },
      );

      const approvedCount = milestoneWires.filter(
        (m) => m.state === ProjectMilestoneState.APPROVED,
      ).length;
      const currentMilestone =
        milestoneWires.find(
          (m) => m.state !== ProjectMilestoneState.APPROVED,
        ) ?? null;
      const overdueCount = milestoneWires.filter((m) => m.is_overdue).length;
      const pendingReviewCount = projectVersions.filter(
        (v) => v.review_decision === ReviewDecision.PENDING,
      ).length;
      const projectExtensions = extensionsByProject.get(project.id) ?? [];
      const pendingExtensionCount = projectExtensions.filter((e) => {
        if (options.pendingExtensionMode === "SUPERVISOR") {
          return (
            e.status ===
            ExtensionRequestStatus.PENDING_SUPERVISOR_RECOMMENDATION
          );
        }
        if (options.pendingExtensionMode === "COORDINATOR") {
          return (
            e.status ===
            ExtensionRequestStatus.RECOMMENDED_PENDING_COORDINATOR
          );
        }
        return isOpenExtensionStatus(e.status);
      }).length;

      const progress: ProgressSummaryWire = {
        total_milestones: milestoneWires.length,
        approved_milestones: approvedCount,
        completion_percentage:
          milestoneWires.length === 0
            ? 0
            : Math.round((approvedCount / milestoneWires.length) * 1000) / 10,
        current_milestone_id: currentMilestone?.milestone_id ?? null,
        current_milestone_sequence: currentMilestone?.sequence_number ?? null,
        current_milestone_title: currentMilestone?.title ?? null,
        current_milestone_state: currentMilestone?.state ?? null,
        overdue_count: overdueCount,
        pending_review_count: pendingReviewCount,
        pending_extension_count: pendingExtensionCount,
      };

      const pendingActions: PendingAction[] = [];
      if (
        topicStatus === TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR ||
        topicStatus === TopicProposalStatus.UNDER_SUPERVISOR_REVIEW
      ) {
        pendingActions.push("TOPIC_AWAITING_REVIEW");
      }
      if (pendingReviewCount > 0) {
        pendingActions.push("SUBMISSION_AWAITING_REVIEW");
      }
      if (pendingExtensionCount > 0) {
        pendingActions.push("EXTENSION_REQUEST_PENDING");
      }
      if (overdueCount > 0) {
        pendingActions.push("OVERDUE_SUBMISSION");
      }

      const activityTimes: number[] = [project.updated_at.getTime()];
      if (latestProposal !== null) {
        activityTimes.push(latestProposal.submitted_at.getTime());
        if (latestProposal.reviewed_at !== null) {
          activityTimes.push(latestProposal.reviewed_at.getTime());
        }
      }
      for (const version of projectVersions) {
        activityTimes.push(version.server_receipt_at.getTime());
        if (version.reviewed_at !== null) {
          activityTimes.push(version.reviewed_at.getTime());
        }
      }
      for (const state of statesByProject.get(project.id) ?? []) {
        activityTimes.push(state.updated_at.getTime());
      }
      for (const extension of projectExtensions) {
        activityTimes.push(extension.requested_at.getTime());
      }
      for (const doc of projectShared) {
        activityTimes.push(doc.updated_at.getTime());
      }

      const summary: ProjectProgressSummaryWire = {
        project_id: project.id,
        programme_id: project.programme_id,
        programme_name: programme?.name ?? "Unknown programme",
        programme_code: programme?.code ?? "",
        academic_session_id: project.academic_session_id,
        academic_session_label: session?.session_label ?? "",
        academic_session_status: (session?.status ??
          "ACTIVE") as AcademicSessionStatus,
        project_type: project.project_type as ProjectType,
        group_id: group?.id ?? null,
        group_code: group?.group_code ?? null,
        lifecycle_status: project.lifecycle_status as ProjectLifecycleStatus,
        approved_topic_title: options.metadataOnly
          ? null
          : project.approved_topic_title,
        topic_status: topicStatus,
        assigned_supervisor_user_id: supervisor?.supervisor_user_id ?? null,
        assigned_supervisor_name: supervisor?.full_name ?? null,
        assigned_supervisor_eligibility_status:
          supervisor?.eligibility_status ?? null,
        students,
        progress,
        milestones: milestoneWires,
        pending_actions: pendingActions,
        is_overdue: overdueCount > 0,
        latest_activity_at: new Date(Math.max(...activityTimes)).toISOString(),
        workspace_path: `/api/v1/projects/${project.id}/workspace`,
      };

      return {
        summary,
        institutionTimezone: timezone,
        projectGuidelinesMarkdown:
          programme?.project_guidelines_markdown ?? null,
        topicDetail: {
          latestProposalId: latestProposal?.id ?? null,
          latestIterationNumber: latestProposal?.iteration_number ?? null,
          proposedTitle: options.metadataOnly
            ? null
            : (latestProposal?.proposed_title ?? null),
          submittedAt: latestProposal?.submitted_at.toISOString() ?? null,
          reviewedAt: latestProposal?.reviewed_at?.toISOString() ?? null,
        },
        supervisor,
        designatedSubmitterRegistrationId:
          designated?.student_registration_id ?? null,
      };
    });
  }

  /** `GET /projects/{project_id}/workspace` (FR-086/FR-099/FR-127). */
  async getProjectWorkspace(
    command: GetProjectWorkspaceCommand,
  ): Promise<GetProjectWorkspaceResult> {
    this.assertTenant(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        let coordinatorScope;
        if (command.actor.activeRole === RoleCode.PROJECT_COORDINATOR) {
          if (command.appointmentId === null) {
            throw scopeDenied(
              "Coordinator workspace access requires an appointment scope (BR-03).",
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
          ...(coordinatorScope === undefined ? {} : { coordinatorScope }),
        });
        const metadataOnly = access.relationship === "COORDINATOR_OF_SCOPE";
        const [assembled] = await this.assembleProjects(
          tx,
          command.institutionId,
          [command.projectId],
          {
            metadataOnly,
            includeMilestoneDescription: true,
            pendingExtensionMode: "OPEN",
            now: new Date(),
          },
        );
        if (assembled === undefined) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Project not found.",
          );
        }
        const { summary } = assembled;
        const defenceRow = await tx.defence_schedules.findFirst({
          where: {
            institution_id: command.institutionId,
            project_id: command.projectId,
          },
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
        });
        // F-61: own published result summary, student viewer only.
        const ownResult =
          access.studentRegistrationId === null
            ? null
            : await tx.consolidated_student_results.findFirst({
                where: {
                  institution_id: command.institutionId,
                  project_id: command.projectId,
                  student_registration_id: access.studentRegistrationId,
                  is_published: true,
                },
                select: {
                  final_rounded_score: true,
                  letter_grade: true,
                  academic_outcome: true,
                  published_at: true,
                },
              });
        return {
          project_id: summary.project_id,
          institution_id: command.institutionId,
          institution_timezone: assembled.institutionTimezone,
          programme_id: summary.programme_id,
          programme_name: summary.programme_name,
          programme_code: summary.programme_code,
          academic_session_id: summary.academic_session_id,
          academic_session_label: summary.academic_session_label,
          academic_session_status: summary.academic_session_status,
          project_type: summary.project_type,
          arrangement_type: summary.project_type,
          lifecycle_status: summary.lifecycle_status,
          group_id: summary.group_id,
          group_code: summary.group_code,
          designated_submitter_registration_id:
            assembled.designatedSubmitterRegistrationId,
          viewer: {
            relationship: access.relationship,
            student_registration_id: access.studentRegistrationId,
            is_designated_submitter: access.isDesignatedSubmitter,
            can_submit_formally:
              access.relationship === "OWNER_STUDENT" ||
              access.relationship === "DESIGNATED_SUBMITTER",
            metadata_only: metadataOnly,
          },
          topic: {
            status: summary.topic_status,
            approved_topic_title: summary.approved_topic_title,
            proposed_title: assembled.topicDetail.proposedTitle,
            latest_proposal_id: assembled.topicDetail.latestProposalId,
            latest_iteration_number:
              assembled.topicDetail.latestIterationNumber,
            submitted_at: assembled.topicDetail.submittedAt,
            reviewed_at: assembled.topicDetail.reviewedAt,
          },
          assigned_supervisor: assembled.supervisor,
          students: summary.students,
          project_guidelines_markdown: assembled.projectGuidelinesMarkdown,
          progress: summary.progress,
          milestones: summary.milestones,
          submission_ledger: summary.milestones,
          pending_actions: summary.pending_actions,
          defence_schedule:
            defenceRow === null
              ? null
              : serializeDefenceSchedule(
                  defenceRow,
                  assembled.institutionTimezone,
                  [],
                  { redactVenueAndInstructions: metadataOnly },
                ),
          published_result:
            ownResult === null || ownResult.published_at === null
              ? null
              : {
                  final_rounded_score: Number(
                    ownResult.final_rounded_score.toString(),
                  ).toFixed(2),
                  letter_grade: ownResult.letter_grade,
                  academic_outcome: ownResult.academic_outcome as
                    | "PASS"
                    | "FAIL",
                  published_at: ownResult.published_at.toISOString(),
                  result_breakdown_path: `/api/v1/student/projects/${command.projectId}/result-breakdown`,
                  completion_status_path: `/api/v1/student/projects/${command.projectId}/completion-status`,
                },
          latest_activity_at: summary.latest_activity_at,
        };
      },
    );
  }

  /** `GET /supervisor/dashboard/projects` (FR-088/FR-100, SEC-12). */
  async listSupervisorDashboardProjects(
    command: ListSupervisorDashboardProjectsCommand,
  ): Promise<ListSupervisorDashboardProjectsResult> {
    this.assertTenant(command);
    if (command.actor.activeRole !== RoleCode.PROJECT_SUPERVISOR) {
      throw scopeDenied(
        "The supervision dashboard requires an active PROJECT_SUPERVISOR role (SEC-12).",
      );
    }
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const assignments = await tx.project_supervision_history.findMany({
          where: {
            institution_id: command.institutionId,
            supervisor_user_id: command.actor.userId,
            assignment_status: "ACTIVE",
          },
          select: { project_id: true },
        });
        const assembled = await this.assembleProjects(
          tx,
          command.institutionId,
          assignments.map((a) => a.project_id),
          {
            metadataOnly: false,
            includeMilestoneDescription: false,
            pendingExtensionMode: "SUPERVISOR",
            now: new Date(),
          },
        );
        const summaries = assembled.map((a) => a.summary);
        const query = command.query;
        const filtered = summaries
          .filter(
            (s) =>
              (query.programme_id === undefined ||
                s.programme_id === query.programme_id) &&
              (query.academic_session_id === undefined ||
                s.academic_session_id === query.academic_session_id) &&
              (query.project_type === undefined ||
                s.project_type === query.project_type) &&
              (query.pending_action === undefined ||
                s.pending_actions.includes(query.pending_action)) &&
              matchesSearch(s, query.search) &&
              matchesMilestoneFilters(s, {
                ...(query.milestone_sequence === undefined
                  ? {}
                  : { milestoneSequence: query.milestone_sequence }),
                ...(query.progress_state === undefined
                  ? {}
                  : { progressState: query.progress_state }),
                ...(query.overdue === undefined
                  ? {}
                  : { overdue: query.overdue }),
              }),
          )
          .sort((a, b) => {
            if (a.is_overdue !== b.is_overdue) return a.is_overdue ? -1 : 1;
            const pendingDiff =
              b.progress.pending_review_count -
              a.progress.pending_review_count;
            if (pendingDiff !== 0) return pendingDiff;
            const activityDiff =
              Date.parse(b.latest_activity_at ?? "") -
              Date.parse(a.latest_activity_at ?? "");
            if (activityDiff !== 0) return activityDiff;
            return a.project_id.localeCompare(b.project_id);
          });
        const { page, nextCursor, hasMore } = paginate(
          filtered,
          query.cursor,
          query.limit,
        );
        return {
          items: page,
          next_cursor: nextCursor,
          has_more: hasMore,
          limit: query.limit,
          total_assigned_projects: summaries.length,
          pending_review_projects: summaries.filter(
            (s) => s.progress.pending_review_count > 0,
          ).length,
          overdue_projects: summaries.filter((s) => s.is_overdue).length,
        };
      },
    );
  }

  /** `GET /coordinator/progress-monitoring` (FR-101, metadata-only). */
  async coordinatorProgressMonitoring(
    command: CoordinatorProgressMonitoringCommand,
  ): Promise<CoordinatorProgressMonitoringResult> {
    this.assertTenant(command);
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await loadCoordinatorScope(tx, {
          institutionId: command.institutionId,
          appointmentId: command.appointmentId,
          coordinatorUserId: command.actor.userId,
        });
        const [projects, scopeMilestones, institution] = await Promise.all([
          tx.projects.findMany({
            where: {
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
            },
            select: { id: true },
          }),
          tx.programme_milestones.findMany({
            where: {
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
            },
            orderBy: { sequence_number: "asc" },
            select: {
              id: true,
              sequence_number: true,
              title: true,
              milestone_type: true,
            },
          }),
          tx.institutions.findUnique({
            where: { id: scope.institutionId },
            select: { timezone_iana: true },
          }),
        ]);
        const assembled = await this.assembleProjects(
          tx,
          scope.institutionId,
          projects.map((p) => p.id),
          {
            metadataOnly: true,
            includeMilestoneDescription: false,
            pendingExtensionMode: "COORDINATOR",
            now: new Date(),
          },
        );
        const summaries = assembled.map((a) => a.summary);

        const topicStatusCounts = emptyTopicStatusCounts();
        const lifecycleStatusCounts: Partial<
          Record<ProjectLifecycleStatus, number>
        > = {};
        for (const summary of summaries) {
          topicStatusCounts[summary.topic_status] += 1;
          lifecycleStatusCounts[summary.lifecycle_status] =
            (lifecycleStatusCounts[summary.lifecycle_status] ?? 0) + 1;
        }
        const milestoneAggregates: CoordinatorMilestoneAggregateWire[] =
          scopeMilestones.map((milestone) => {
            const stateCounts = emptyStateCounts();
            let overdueCount = 0;
            for (const summary of summaries) {
              const row = summary.milestones.find(
                (m) => m.milestone_id === milestone.id,
              );
              if (row === undefined) continue;
              stateCounts[row.state] += 1;
              if (row.is_overdue) overdueCount += 1;
            }
            return {
              milestone_id: milestone.id,
              sequence_number: milestone.sequence_number,
              title: milestone.title,
              milestone_type: milestone.milestone_type as MilestoneType,
              total_projects: summaries.length,
              state_counts: stateCounts,
              overdue_count: overdueCount,
              approved_percentage:
                summaries.length === 0
                  ? 0
                  : Math.round(
                      (stateCounts[ProjectMilestoneState.APPROVED] /
                        summaries.length) *
                        1000,
                    ) / 10,
            };
          });

        const query = command.query;
        const filtered = summaries
          .filter(
            (s) =>
              (query.project_type === undefined ||
                s.project_type === query.project_type) &&
              (query.supervisor_user_id === undefined ||
                s.assigned_supervisor_user_id === query.supervisor_user_id) &&
              (query.has_supervisor === undefined ||
                (s.assigned_supervisor_user_id !== null) ===
                  query.has_supervisor) &&
              (query.topic_status === undefined ||
                s.topic_status === query.topic_status) &&
              (query.lifecycle_status === undefined ||
                s.lifecycle_status === query.lifecycle_status) &&
              (query.pending_action === undefined ||
                s.pending_actions.includes(query.pending_action)) &&
              matchesSearch(s, query.search) &&
              matchesMilestoneFilters(s, {
                ...(query.milestone_id === undefined
                  ? {}
                  : { milestoneId: query.milestone_id }),
                ...(query.milestone_sequence === undefined
                  ? {}
                  : { milestoneSequence: query.milestone_sequence }),
                ...(query.progress_state === undefined
                  ? {}
                  : { progressState: query.progress_state }),
                ...(query.overdue === undefined
                  ? {}
                  : { overdue: query.overdue }),
              }),
          )
          .sort((a, b) => {
            const keyA =
              a.group_code ?? a.students[0]?.matriculation_number ?? a.project_id;
            const keyB =
              b.group_code ?? b.students[0]?.matriculation_number ?? b.project_id;
            const diff = keyA.localeCompare(keyB);
            return diff !== 0 ? diff : a.project_id.localeCompare(b.project_id);
          });
        const { page, nextCursor, hasMore } = paginate(
          filtered,
          query.cursor,
          query.limit,
        );

        return {
          programme_id: scope.programmeId,
          programme_name: scope.programmeName,
          programme_code: scope.programmeCode,
          academic_session_id: scope.academicSessionId,
          academic_session_label: scope.academicSessionLabel,
          academic_session_status: scope.academicSessionStatus,
          institution_timezone: institution?.timezone_iana ?? "Africa/Lagos",
          aggregates: {
            total_projects: summaries.length,
            individual_projects: summaries.filter(
              (s) => s.project_type === "INDIVIDUAL",
            ).length,
            group_projects: summaries.filter(
              (s) => s.project_type === "GROUP",
            ).length,
            projects_with_supervisor: summaries.filter(
              (s) => s.assigned_supervisor_user_id !== null,
            ).length,
            projects_without_supervisor: summaries.filter(
              (s) => s.assigned_supervisor_user_id === null,
            ).length,
            overdue_projects: summaries.filter((s) => s.is_overdue).length,
            pending_review_projects: summaries.filter(
              (s) => s.progress.pending_review_count > 0,
            ).length,
            pending_extension_projects: summaries.filter(
              (s) => s.progress.pending_extension_count > 0,
            ).length,
            topic_status_counts: topicStatusCounts,
            lifecycle_status_counts: lifecycleStatusCounts,
            milestones: milestoneAggregates,
          },
          items: page,
          next_cursor: nextCursor,
          has_more: hasMore,
          limit: query.limit,
          filtered_total: filtered.length,
        };
      },
    );
  }
}
