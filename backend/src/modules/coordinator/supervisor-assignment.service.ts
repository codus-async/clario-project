import {
  ProjectLifecycleStatus,
  ProjectType,
  RoleCode,
  SupervisorEligibilityStatus,
  TopicProposalStatus,
  UserAccountStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import {
  Prisma,
  type topic_proposal_status_enum,
} from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import {
  SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT,
  SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorCommand,
  assertCoordinatorScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type { CoordinatorScope } from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import type {
  AssignSupervisorResultWire,
  CoordinatorSupervisorSelectorItemWire,
  SupervisorAssignmentWire,
} from "./supervisor-assignment.serializer.js";
import type {
  AssignSupervisorCommand,
  AssignSupervisorResult,
  ListCoordinatorSupervisorsCommand,
  ListCoordinatorSupervisorsResult,
  ReassignSupervisorCommand,
  ReassignSupervisorResult,
} from "./supervisor-assignment.types.js";

type Tx = Prisma.TransactionClient;

/**
 * F-24 supervisor assignment + F-25-lite workload counts (REST Module C,
 * FR-081–FR-083), Slice 4 Step 5.
 *
 * Allocate-first completes here: project shell (Step 3) → submitted
 * topic (Step 4) → supervisor. Assignment is gated on a current
 * proposal in `SUBMITTED_AWAITING_SUPERVISOR` (BR-04/BR-05, approved
 * decision 11 — rejected/superseded/alternative-suggested proposals do
 * not satisfy the gate; the DB trigger counts any proposal, so this
 * service rule is deliberately stricter) and on supervisor eligibility
 * AVAILABLE (AC-F16-02/FR-055 — where F-16 eligibility finally bites),
 * an ACTIVE account and an active PROJECT_SUPERVISOR role. Bulk
 * assignment is all-or-nothing under the per-institution lifecycle
 * lock: every project is validated before any write, so one ineligible
 * project rolls the whole batch back and concurrent assignment of the
 * same project yields exactly one success (the partial unique on
 * ACTIVE supervision history is the backstop).
 *
 * Assigning over an existing ACTIVE supervisor is rejected — changing
 * supervisor is F-27 reassignment (Step 6), never a silent overwrite.
 * FR-053 permitted supervision programmes and F-26 workload limits are
 * deferred (decisions 2–3): any AVAILABLE supervisor in the institution
 * is assignable, and the selector's workload count is read-only
 * information for coordinator judgment.
 *
 * Effects per project, one transaction: ACTIVE supervision-history row
 * (supervisory access thereafter by relationship, SEC-12),
 * `projects.current_supervisor_user_id` sync, proposal →
 * `UNDER_SUPERVISOR_REVIEW` (FR-083), in-transaction audit (IDs/status
 * only), outbox notifications to the supervisor and every student on
 * the project (summary + deep link, never topic content, FR-248).
 * IA/PA are denied by PEP classification of the coordinator prefix.
 * Step 6 adds F-27 reassignment to this service (see
 * {@link SupervisorAssignmentService.reassignSupervisor}).
 */

interface UserRow {
  id: string;
  full_name: string;
  email: string;
  account_status: string;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

export interface SupervisorAssignmentServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class SupervisorAssignmentService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: SupervisorAssignmentServiceDeps) {
    this.deps = deps.dependencies;
  }

  private async loadScope(
    tx: Tx,
    command: {
      institutionId: string;
      appointmentId: string;
      actor: { userId: string };
    },
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async loadUsers(
    tx: Tx,
    institutionId: string,
    userIds: readonly string[],
  ): Promise<Map<string, UserRow>> {
    const ids = [...new Set(userIds)];
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await tx.users.findMany({
      where: { id: { in: ids }, institution_id: institutionId },
      select: {
        id: true,
        full_name: true,
        email: true,
        account_status: true,
      },
    });
    return new Map(rows.map((row) => [row.id, row]));
  }

  /** User ids holding an ACTIVE PROJECT_SUPERVISOR assignment. */
  private async supervisorRoleHolderIds(
    tx: Tx,
    institutionId: string,
    userIds: readonly string[],
  ): Promise<Set<string>> {
    if (userIds.length === 0) {
      return new Set();
    }
    const rows = await tx.user_role_assignments.findMany({
      where: {
        institution_id: institutionId,
        user_id: { in: [...new Set(userIds)] },
        role_code: RoleCode.PROJECT_SUPERVISOR,
        status: "ACTIVE",
      },
      select: { user_id: true },
    });
    return new Set(rows.map((row) => row.user_id));
  }

  /** Institution-wide ACTIVE assignment counts per supervisor record. */
  private async activeCountsByRecord(
    tx: Tx,
    institutionId: string,
    supervisorRecordIds: readonly string[],
  ): Promise<Map<string, number>> {
    if (supervisorRecordIds.length === 0) {
      return new Map();
    }
    const grouped = await tx.project_supervision_history.groupBy({
      by: ["supervisor_record_id"],
      where: {
        institution_id: institutionId,
        supervisor_record_id: { in: [...new Set(supervisorRecordIds)] },
        assignment_status: "ACTIVE",
      },
      _count: { _all: true },
    });
    return new Map(
      grouped.map((row) => [row.supervisor_record_id, row._count._all]),
    );
  }

  // -------------------------------------------------------------------------
  // Selector (F-24 + F-25-lite counts, AC-F16-02 exclusion)
  // -------------------------------------------------------------------------

  async listSupervisors(
    command: ListCoordinatorSupervisorsCommand,
  ): Promise<ListCoordinatorSupervisorsResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        // Scope load only: the selector is institution-wide (FR-084's
        // "within the institution"; FR-053 deferred), but the caller
        // must still hold a live appointment (BR-03). Reads stay open
        // in CLOSED sessions / archived programmes.
        await this.loadScope(tx, command);

        const records = await tx.supervisor_records.findMany({
          where: {
            institution_id: command.institutionId,
            eligibility_status: SupervisorEligibilityStatus.AVAILABLE,
            ...(command.query.primary_department_id !== undefined
              ? {
                  primary_department_id:
                    command.query.primary_department_id,
                }
              : {}),
          },
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          select: {
            id: true,
            user_id: true,
            primary_department_id: true,
            academic_title: true,
            specialization_tags: true,
            eligibility_status: true,
          },
        });
        if (records.length === 0) {
          return {
            items: [],
            next_cursor: null,
            has_more: false,
            limit: command.query.limit,
          };
        }

        const [users, roleHolders, departments, counts] = await Promise.all([
          this.loadUsers(
            tx,
            command.institutionId,
            records.map((row) => row.user_id),
          ),
          this.supervisorRoleHolderIds(
            tx,
            command.institutionId,
            records.map((row) => row.user_id),
          ),
          tx.departments.findMany({
            where: {
              institution_id: command.institutionId,
              id: {
                in: [
                  ...new Set(records.map((row) => row.primary_department_id)),
                ],
              },
            },
            select: { id: true, name: true },
          }),
          this.activeCountsByRecord(
            tx,
            command.institutionId,
            records.map((row) => row.id),
          ),
        ]);
        const departmentNameById = new Map(
          departments.map((row) => [row.id, row.name]),
        );

        // Only assignable supervisors are selectable (AC-F16-02): the
        // selector mirrors the assignment gates exactly.
        const items: CoordinatorSupervisorSelectorItemWire[] = records
          .filter((record) => {
            const user = users.get(record.user_id);
            return (
              user !== undefined &&
              user.account_status === UserAccountStatus.ACTIVE &&
              roleHolders.has(record.user_id)
            );
          })
          .map((record) => ({
            supervisor_record_id: record.id,
            supervisor_user_id: record.user_id,
            full_name: users.get(record.user_id)?.full_name ?? "",
            academic_title: record.academic_title,
            primary_department_id: record.primary_department_id,
            primary_department_name:
              departmentNameById.get(record.primary_department_id) ?? "",
            specialization_tags: [...record.specialization_tags],
            eligibility_status:
              record.eligibility_status as SupervisorEligibilityStatus,
            active_assigned_projects_count: counts.get(record.id) ?? 0,
          }))
          .sort(
            (a, b) =>
              a.full_name.localeCompare(b.full_name) ||
              a.supervisor_record_id.localeCompare(b.supervisor_record_id),
          );

        const search = command.query.search?.toLowerCase();
        const filtered =
          search === undefined
            ? items
            : items.filter((item) =>
                [
                  item.full_name,
                  item.academic_title,
                  item.primary_department_name,
                  ...item.specialization_tags,
                ].some((value) => value.toLowerCase().includes(search)),
              );

        let startIndex = 0;
        if (command.query.cursor !== undefined) {
          const cursorIndex = filtered.findIndex(
            (item) => item.supervisor_record_id === command.query.cursor,
          );
          if (cursorIndex === -1) {
            throw validationError(
              "cursor",
              "cursor does not reference a supervisor in this selector list.",
            );
          }
          startIndex = cursorIndex + 1;
        }
        const page = filtered.slice(
          startIndex,
          startIndex + command.query.limit,
        );
        const hasMore = startIndex + page.length < filtered.length;
        const last = page.at(-1) ?? null;
        return {
          items: page,
          next_cursor: hasMore && last !== null ? last.supervisor_record_id : null,
          has_more: hasMore,
          limit: command.query.limit,
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // Assignment (FR-081–FR-083, AC-F24-01/02, AC-F16-02, BR-05)
  // -------------------------------------------------------------------------

  async assignSupervisor(
    command: AssignSupervisorCommand,
  ): Promise<AssignSupervisorResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        // Bulk atomicity + one-ACTIVE-supervisor are service-enforced
        // under the lifecycle lock; concurrent batches touching the
        // same project serialise and exactly one succeeds.
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);

        // Supervisor gates (AC-F16-02): record in tenant, AVAILABLE,
        // ACTIVE account, active PROJECT_SUPERVISOR role. Cross-tenant
        // records are indistinguishable from missing ones.
        const record = await tx.supervisor_records.findFirst({
          where: {
            id: command.body.supervisor_record_id,
            institution_id: scope.institutionId,
          },
          select: {
            id: true,
            user_id: true,
            eligibility_status: true,
          },
        });
        if (record === null) {
          throw validationError(
            "supervisor_record_id",
            "supervisor_record_id does not reference a supervisor record in this institution.",
          );
        }
        if (
          record.eligibility_status !== SupervisorEligibilityStatus.AVAILABLE
        ) {
          throw validationError(
            "supervisor_record_id",
            "This supervisor is not AVAILABLE and cannot receive new project assignments (AC-F16-02).",
          );
        }
        const supervisorUsers = await this.loadUsers(tx, scope.institutionId, [
          record.user_id,
        ]);
        const supervisor = supervisorUsers.get(record.user_id);
        if (
          supervisor === undefined ||
          supervisor.account_status !== UserAccountStatus.ACTIVE
        ) {
          throw validationError(
            "supervisor_record_id",
            "This supervisor's account is not ACTIVE and cannot receive new project assignments.",
          );
        }
        const roleHolders = await this.supervisorRoleHolderIds(
          tx,
          scope.institutionId,
          [record.user_id],
        );
        if (!roleHolders.has(record.user_id)) {
          throw validationError(
            "supervisor_record_id",
            "This supervisor does not currently hold the PROJECT_SUPERVISOR role and cannot receive new project assignments.",
          );
        }

        // Project gates: every project in the appointment scope
        // (BR-03), unassigned, with a current submitted proposal
        // (BR-05). All validated before any write (decision 11).
        const projectIds = command.body.project_ids;
        const projects = await tx.projects.findMany({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            id: { in: projectIds },
          },
          select: {
            id: true,
            project_type: true,
            lifecycle_status: true,
            current_supervisor_user_id: true,
          },
        });
        if (projects.length !== projectIds.length) {
          throw validationError(
            "project_ids",
            "Every project must belong to this coordinator's programme and academic session scope (BR-03).",
          );
        }
        const projectById = new Map(projects.map((row) => [row.id, row]));

        const existingAssignments =
          await tx.project_supervision_history.findMany({
            where: {
              institution_id: scope.institutionId,
              project_id: { in: projectIds },
              assignment_status: "ACTIVE",
            },
            select: { project_id: true },
          });
        const assignedProjectIds = new Set(
          existingAssignments.map((row) => row.project_id),
        );

        const proposals = await tx.topic_proposals.findMany({
          where: {
            institution_id: scope.institutionId,
            project_id: { in: projectIds },
          },
          orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
          select: { id: true, project_id: true, status: true },
        });
        const latestProposalByProject = new Map<
          string,
          (typeof proposals)[number]
        >();
        for (const proposal of proposals) {
          if (!latestProposalByProject.has(proposal.project_id)) {
            latestProposalByProject.set(proposal.project_id, proposal);
          }
        }

        for (const projectId of projectIds) {
          const project = projectById.get(projectId);
          if (project === undefined) {
            // Unreachable: length check above. Fail closed anyway.
            throw validationError(
              "project_ids",
              "Every project must belong to this coordinator's programme and academic session scope (BR-03).",
            );
          }
          if (
            assignedProjectIds.has(projectId) ||
            project.current_supervisor_user_id !== null
          ) {
            throw validationError(
              "project_ids",
              "One or more projects already have an assigned supervisor; changing supervisor requires reassignment (F-27).",
            );
          }
          if (
            project.lifecycle_status !==
            ProjectLifecycleStatus.TOPIC_PROPOSAL
          ) {
            throw validationError(
              "project_ids",
              "One or more projects are not in the topic-proposal stage and cannot receive a first supervisor assignment.",
            );
          }
          const latest = latestProposalByProject.get(projectId);
          if (
            latest === undefined ||
            latest.status !==
              TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR
          ) {
            throw new AppError(
              ERROR_CODES.BR_05_TOPIC_REQUIRED_BEFORE_SUPERVISOR,
              "A supervisor can only be assigned after the student or group has submitted a topic proposal awaiting supervisor review (BR-04, BR-05).",
            );
          }
        }

        // Notification context (summary only, FR-248).
        const institution = await tx.institutions.findUnique({
          where: { id: scope.institutionId },
          select: { name: true },
        });
        if (institution === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Institution not found.",
          );
        }
        const registrations =
          await tx.student_project_registrations.findMany({
            where: {
              institution_id: scope.institutionId,
              project_id: { in: projectIds },
            },
            select: { project_id: true, student_user_id: true },
          });
        const studentUsers = await this.loadUsers(
          tx,
          scope.institutionId,
          registrations.map((row) => row.student_user_id),
        );
        const studentsByProject = new Map<string, UserRow[]>();
        for (const registration of registrations) {
          if (registration.project_id === null) {
            continue;
          }
          const user = studentUsers.get(registration.student_user_id);
          if (user === undefined) {
            continue;
          }
          const list = studentsByProject.get(registration.project_id) ?? [];
          if (!list.some((row) => row.id === user.id)) {
            list.push(user);
          }
          studentsByProject.set(registration.project_id, list);
        }

        const assignedAt = new Date();
        const assignments: SupervisorAssignmentWire[] = [];
        for (const projectId of projectIds) {
          const project = projectById.get(projectId);
          const latest = latestProposalByProject.get(projectId);
          if (project === undefined || latest === undefined) {
            throw new Error("validated project vanished during assignment");
          }

          const history = await tx.project_supervision_history.create({
            data: {
              institution_id: scope.institutionId,
              programme_id: scope.programmeId,
              academic_session_id: scope.academicSessionId,
              project_id: projectId,
              supervisor_user_id: record.user_id,
              supervisor_record_id: record.id,
              assignment_status: "ACTIVE",
              assigned_by_coordinator_id: command.actor.userId,
              assigned_at: assignedAt,
            },
            select: { id: true, assigned_at: true },
          });
          await tx.projects.update({
            where: { id: projectId },
            data: {
              current_supervisor_user_id: record.user_id,
              updated_at: assignedAt,
            },
          });
          await tx.topic_proposals.update({
            where: { id: latest.id },
            data: {
              status:
                TopicProposalStatus.UNDER_SUPERVISOR_REVIEW as topic_proposal_status_enum,
            },
          });

          await appendCoordinatorAudit(
            this.deps.auditWriter.appendAuditRecord,
            tx,
            {
              scope,
              actor: command.actor,
              actionCode: AUDIT_ACTIONS.SUPERVISOR_ASSIGNED,
              targetEntityType: "project_supervision_history",
              targetEntityId: history.id,
              projectId,
              isConfidentialAcademicPayload: true,
              resultingState: {
                supervisor_record_id: record.id,
                supervisor_user_id: record.user_id,
                topic_proposal_id: latest.id,
                topic_status: TopicProposalStatus.UNDER_SUPERVISOR_REVIEW,
                bulk_project_count: projectIds.length,
              },
            },
          );

          const recipients: { user: UserRow; kind: "SUPERVISOR" | "STUDENT" }[] =
            [
              { user: supervisor, kind: "SUPERVISOR" },
              ...(studentsByProject.get(projectId) ?? []).map((user) => ({
                user,
                kind: "STUDENT" as const,
              })),
            ];
          for (const recipient of recipients) {
            await tx.transactional_outbox_events.create({
              data: {
                institution_id: scope.institutionId,
                event_type: SUPERVISOR_ASSIGNMENT_NOTIFICATION_EVENT,
                aggregate_type: "project",
                aggregate_id: projectId,
                payload_jsonb: {
                  institution_id: scope.institutionId,
                  institution_name: institution.name,
                  email: recipient.user.email,
                  full_name: recipient.user.full_name,
                  programme_name: scope.programmeName,
                  programme_code: scope.programmeCode,
                  academic_session_label: scope.academicSessionLabel,
                  deep_link_path: `/projects/${projectId}/topic-proposals`,
                  project_id: projectId,
                  recipient_kind: recipient.kind,
                  supervisor_full_name: supervisor.full_name,
                } satisfies Prisma.InputJsonObject,
              },
            });
          }

          assignments.push({
            project_id: projectId,
            project_type: project.project_type as ProjectType,
            supervisor_record_id: record.id,
            supervisor_user_id: record.user_id,
            supervisor_full_name: supervisor.full_name,
            topic_proposal_id: latest.id,
            topic_status: TopicProposalStatus.UNDER_SUPERVISOR_REVIEW,
            assigned_at: history.assigned_at.toISOString(),
            // Filled after the batch: count includes every assignment.
            active_assigned_projects_count: 0,
          });
        }

        const counts = await this.activeCountsByRecord(
          tx,
          scope.institutionId,
          [record.id],
        );
        const finalCount = counts.get(record.id) ?? assignments.length;
        for (const assignment of assignments) {
          assignment.active_assigned_projects_count = finalCount;
        }

        const result: AssignSupervisorResultWire = {
          assignments,
          assigned_count: assignments.length,
        };
        return result;
      },
    );
  }

  // -------------------------------------------------------------------------
  // Reassignment (F-27, FR-084/FR-085, AC-F27-01/02, BR-10/BR-16)
  // -------------------------------------------------------------------------

  /**
   * Atomic handover under the lifecycle lock: the former ACTIVE
   * history row flips to `REASSIGNED_HISTORICAL` (ended_at/by/reason —
   * existing columns, zero schema changes), a new ACTIVE row is
   * created, and `current_supervisor_user_id` syncs. Topic status,
   * prior approvals and the approved title are deliberately untouched
   * (BR-10): a proposal `UNDER_SUPERVISOR_REVIEW` stays awaiting the
   * new supervisor, an APPROVED topic stays approved. Both supervisors
   * remain in history forever, so neither can ever examine the project
   * (BR-16/AC-F27-02 — the DB trigger backstops examiner appointment;
   * this service additionally blocks reassigning *to* a sitting
   * examiner, FR-162). A→B→A is allowed (decision 12): history simply
   * accumulates. The former supervisor loses access the moment the
   * history flips, because `loadProjectAccess` keys on the ACTIVE row
   * (SEC-12, AC-F27-01).
   *
   * Gates: project in appointment scope (cross-scope/cross-tenant
   * reads as 404), an ACTIVE supervisor exists (otherwise F-24 is the
   * route), results not yet published (decision 12 — lifecycle
   * RESULTS_PUBLISHED/COMPLETED, result-approval PUBLISHED,
   * `published_at`, or any published consolidated result), the new
   * supervisor passes the F-24 selector gates (in-tenant, AVAILABLE,
   * ACTIVE account, active PROJECT_SUPERVISOR role), differs from the
   * current supervisor, and is not a sitting ACTIVE examiner on the
   * project (FR-162/BR-16). Reason is coordinator text: it lands on
   * the former history row and as the audit justification (Step 3
   * membership-justification precedent), never in outbox payloads or
   * the response. Notifications go to the new supervisor, the former
   * supervisor and every student on the project (summary + deep link,
   * no topic content, FR-248).
   */
  async reassignSupervisor(
    command: ReassignSupervisorCommand,
  ): Promise<ReassignSupervisorResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertCoordinatorScopeWritable(scope);

        const project = await tx.projects.findFirst({
          where: {
            id: command.projectId,
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          select: {
            id: true,
            project_type: true,
            lifecycle_status: true,
            result_approval_status: true,
            published_at: true,
            current_supervisor_user_id: true,
          },
        });
        if (project === null) {
          // Cross-scope and cross-tenant projects are indistinguishable
          // from nonexistent ones (BR-03, SEC-11).
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Project not found.",
          );
        }

        const current = await tx.project_supervision_history.findFirst({
          where: {
            institution_id: scope.institutionId,
            project_id: project.id,
            assignment_status: "ACTIVE",
          },
          select: {
            id: true,
            supervisor_user_id: true,
            supervisor_record_id: true,
          },
        });
        if (current === null) {
          throw validationError(
            "project_id",
            "This project has no active supervisor to reassign from; assign a supervisor first (F-24).",
          );
        }

        // Results-published block (decision 12), enforced against every
        // representable publication signal.
        const publishedResults =
          await tx.consolidated_student_results.count({
            where: {
              institution_id: scope.institutionId,
              project_id: project.id,
              is_published: true,
            },
          });
        if (
          project.lifecycle_status ===
            ProjectLifecycleStatus.RESULTS_PUBLISHED ||
          project.lifecycle_status === ProjectLifecycleStatus.COMPLETED ||
          project.result_approval_status === "PUBLISHED" ||
          project.published_at !== null ||
          publishedResults > 0
        ) {
          throw validationError(
            "project_id",
            "This project's results have been published; its supervisor can no longer be reassigned.",
          );
        }

        // New-supervisor gates mirror the F-24 selector exactly.
        const record = await tx.supervisor_records.findFirst({
          where: {
            id: command.body.supervisor_record_id,
            institution_id: scope.institutionId,
          },
          select: { id: true, user_id: true, eligibility_status: true },
        });
        if (record === null) {
          throw validationError(
            "supervisor_record_id",
            "supervisor_record_id does not reference a supervisor record in this institution.",
          );
        }
        if (
          record.id === current.supervisor_record_id ||
          record.user_id === current.supervisor_user_id
        ) {
          throw validationError(
            "supervisor_record_id",
            "The new supervisor must differ from the project's current supervisor (FR-084).",
          );
        }
        if (
          record.eligibility_status !== SupervisorEligibilityStatus.AVAILABLE
        ) {
          throw validationError(
            "supervisor_record_id",
            "This supervisor is not AVAILABLE and cannot receive new project assignments (AC-F16-02).",
          );
        }
        const users = await this.loadUsers(tx, scope.institutionId, [
          record.user_id,
          current.supervisor_user_id,
        ]);
        const supervisor = users.get(record.user_id);
        if (
          supervisor === undefined ||
          supervisor.account_status !== UserAccountStatus.ACTIVE
        ) {
          throw validationError(
            "supervisor_record_id",
            "This supervisor's account is not ACTIVE and cannot receive new project assignments.",
          );
        }
        const roleHolders = await this.supervisorRoleHolderIds(
          tx,
          scope.institutionId,
          [record.user_id],
        );
        if (!roleHolders.has(record.user_id)) {
          throw validationError(
            "supervisor_record_id",
            "This supervisor does not currently hold the PROJECT_SUPERVISOR role and cannot receive new project assignments.",
          );
        }

        // FR-162/BR-16: never reassign to a sitting examiner.
        const examinerAppointment =
          await tx.examiner_appointments.findFirst({
            where: {
              institution_id: scope.institutionId,
              project_id: project.id,
              examiner_user_id: record.user_id,
              status: "ACTIVE",
            },
            select: { id: true },
          });
        if (examinerAppointment !== null) {
          throw new AppError(
            ERROR_CODES.BR_16_EXAMINER_SUPERVISOR_CONFLICT,
            "This supervisor is already appointed as an examiner on this project; remove the examiner appointment before reassigning supervision to them (FR-162, BR-16).",
          );
        }

        // Current proposal snapshot for the response/audit only — its
        // status is preserved, never transitioned (BR-10).
        const latestProposal = await tx.topic_proposals.findFirst({
          where: {
            institution_id: scope.institutionId,
            project_id: project.id,
          },
          orderBy: [{ iteration_number: "desc" }, { submitted_at: "desc" }],
          select: { id: true, status: true },
        });

        const institution = await tx.institutions.findUnique({
          where: { id: scope.institutionId },
          select: { name: true },
        });
        if (institution === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Institution not found.",
          );
        }
        const registrations =
          await tx.student_project_registrations.findMany({
            where: {
              institution_id: scope.institutionId,
              project_id: project.id,
            },
            select: { student_user_id: true },
          });
        const studentUsers = await this.loadUsers(
          tx,
          scope.institutionId,
          registrations.map((row) => row.student_user_id),
        );
        const students = [
          ...new Map(
            registrations
              .map((row) => studentUsers.get(row.student_user_id))
              .filter((user) => user !== undefined)
              .map((user) => [user.id, user]),
          ).values(),
        ];
        const former = users.get(current.supervisor_user_id);

        const reassignedAt = new Date();
        await tx.project_supervision_history.update({
          where: { id: current.id },
          data: {
            assignment_status: "REASSIGNED_HISTORICAL",
            ended_at: reassignedAt,
            ended_by_coordinator_id: command.actor.userId,
            reassignment_reason: command.body.reason,
          },
        });
        const history = await tx.project_supervision_history.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            project_id: project.id,
            supervisor_user_id: record.user_id,
            supervisor_record_id: record.id,
            assignment_status: "ACTIVE",
            assigned_by_coordinator_id: command.actor.userId,
            assigned_at: reassignedAt,
          },
          select: { id: true, assigned_at: true },
        });
        await tx.projects.update({
          where: { id: project.id },
          data: {
            current_supervisor_user_id: record.user_id,
            updated_at: reassignedAt,
          },
        });

        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.SUPERVISOR_REASSIGNED,
            targetEntityType: "project_supervision_history",
            targetEntityId: history.id,
            projectId: project.id,
            isConfidentialAcademicPayload: true,
            justificationReason: command.body.reason,
            previousState: {
              supervisor_record_id: current.supervisor_record_id,
              supervisor_user_id: current.supervisor_user_id,
              supervision_history_id: current.id,
              assignment_status: "ACTIVE",
            },
            resultingState: {
              supervisor_record_id: record.id,
              supervisor_user_id: record.user_id,
              supervision_history_id: history.id,
              assignment_status: "ACTIVE",
              previous_assignment_status: "REASSIGNED_HISTORICAL",
              lifecycle_status: project.lifecycle_status,
              topic_proposal_id: latestProposal?.id ?? null,
              topic_status: latestProposal?.status ?? null,
            },
          },
        );

        const recipients: {
          user: UserRow;
          kind: "NEW_SUPERVISOR" | "FORMER_SUPERVISOR" | "STUDENT";
        }[] = [
          { user: supervisor, kind: "NEW_SUPERVISOR" },
          ...(former !== undefined
            ? [{ user: former, kind: "FORMER_SUPERVISOR" as const }]
            : []),
          ...students.map((user) => ({
            user,
            kind: "STUDENT" as const,
          })),
        ];
        for (const recipient of recipients) {
          await tx.transactional_outbox_events.create({
            data: {
              institution_id: scope.institutionId,
              event_type: SUPERVISOR_REASSIGNMENT_NOTIFICATION_EVENT,
              aggregate_type: "project",
              aggregate_id: project.id,
              payload_jsonb: {
                institution_id: scope.institutionId,
                institution_name: institution.name,
                email: recipient.user.email,
                full_name: recipient.user.full_name,
                programme_name: scope.programmeName,
                programme_code: scope.programmeCode,
                academic_session_label: scope.academicSessionLabel,
                deep_link_path: `/projects/${project.id}/topic-proposals`,
                project_id: project.id,
                recipient_kind: recipient.kind,
                supervisor_full_name: supervisor.full_name,
              } satisfies Prisma.InputJsonObject,
            },
          });
        }

        const counts = await this.activeCountsByRecord(
          tx,
          scope.institutionId,
          [record.id],
        );
        return {
          project_id: project.id,
          project_type: project.project_type as ProjectType,
          lifecycle_status:
            project.lifecycle_status as ProjectLifecycleStatus,
          previous_supervisor_record_id: current.supervisor_record_id,
          previous_supervisor_user_id: current.supervisor_user_id,
          previous_supervisor_full_name: former?.full_name ?? "",
          supervisor_record_id: record.id,
          supervisor_user_id: record.user_id,
          supervisor_full_name: supervisor.full_name,
          topic_proposal_id: latestProposal?.id ?? null,
          topic_status:
            (latestProposal?.status as TopicProposalStatus | undefined) ??
            null,
          reassigned_at: history.assigned_at.toISOString(),
          active_assigned_projects_count: counts.get(record.id) ?? 1,
        };
      },
    );
  }
}
