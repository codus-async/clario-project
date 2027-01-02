import {
  AssessmentSubmissionStatus,
  ExaminerAppointmentStatus,
  ProjectLifecycleStatus,
  RoleCode,
  UserAccountStatus,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import {
  EXAMINER_APPOINTMENT_NOTIFICATION_EVENT,
  EXAMINER_REMOVAL_NOTIFICATION_EVENT,
} from "../../infrastructure/outbox/outbox-events.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { invalidateConsolidationInTransaction } from "../workspace/consolidation-engine.js";
import { appendCoordinatorAudit } from "./coordinator-audit.js";
import {
  assertCoordinatorCommand,
  assertExaminationScopeWritable,
  loadCoordinatorScope,
} from "./coordinator-scope.js";
import type { CoordinatorScope } from "./coordinator.types.js";
import type { CoordinatorDependencies } from "./deps.js";
import {
  serializeAppointment,
  serializePanel,
  type AppointmentRow,
  type ExaminerAppointmentWire,
  type PanelRow,
} from "./examiner-appointment.serializer.js";
import type {
  AppointExaminersCommand,
  AppointExaminersResult,
  AssignExaminerCommand,
  AssignExaminerResult,
  CreateExaminationPanelCommand,
  CreateExaminationPanelResult,
  ListExaminationPanelsCommand,
  ListExaminationPanelsResult,
  ListProjectExaminersCommand,
  ListProjectExaminersResult,
  RemoveExaminerCommand,
  RemoveExaminerResult,
} from "./examiner-appointment.types.js";

type Tx = Prisma.TransactionClient;

/**
 * F-46/F-47/F-48 examiner appointment, panels and independence
 * (FR-153–FR-164, Slice 6 Step 1).
 *
 * Appointment requires a project in coordinator scope (BR-03) at
 * FINAL_SUBMITTED/UNDER_EXAMINATION (decision 13: the first
 * appointment moves FINAL_SUBMITTED → UNDER_EXAMINATION), an ACTIVE
 * account holding the PROJECT_EXAMINER role (decision 5; external
 * examiners without accounts have no model), and independence:
 * a current *or former* supervisor can never examine (BR-16/FR-161,
 * AC-F48-01). The service pre-check produces a clean 409; the DB
 * trigger `enforce_examiner_independence_trg` is the backstop and
 * its exception is translated, never leaked as a 500.
 *
 * Bulk forms (FR-155) mirror F-24: many examiners → one project and
 * one examiner → many projects, both all-or-nothing under the
 * per-institution lifecycle lock, every pair validated before any
 * write. A panel (FR-158/FR-159) is a named reusable configuration
 * carrying `required_examiner_count`; appointing under a panel sets
 * the project's `required_examiner_panel_size`, which consolidation
 * gating reads (decision 6, Step 6). Panels have no member table —
 * membership is the appointments carrying the panel id.
 *
 * Each appointment initialises its examiner assessment record
 * (FR-156, PENDING). Removal (FR-157) is a soft-remove with reason,
 * blocked once that examiner has submitted (decision 7) and after
 * result approval/publication; before submit it discards the
 * PENDING/DRAFT assessment row, and access ends immediately because
 * examination access keys on the ACTIVE appointment (SEC-13,
 * AC-F46-02; material access itself lands in Step 3).
 *
 * CLOSED sessions stay writable under the narrow examination
 * carve-out (decision 20); archived programmes block. Audit carries
 * IDs/status/counts only (removal reason as justification, never in
 * outbox/response); notifications are summary + deep link (FR-248).
 * IA/PA are denied by PEP classification of the coordinator prefix.
 */

interface UserRow {
  id: string;
  full_name: string;
  email: string;
  account_status: string;
}

interface ProjectRow {
  id: string;
  lifecycle_status: string;
  result_approval_status: string;
  published_at: Date | null;
  required_examiner_panel_size: number;
}

function validationError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

function stateConflict(detail: string): AppError {
  return new AppError(
    ERROR_CODES.EXAMINER_APPOINTMENT_STATE_CONFLICT,
    detail,
  );
}

function br16Error(): AppError {
  return new AppError(
    ERROR_CODES.BR_16_EXAMINER_SUPERVISOR_CONFLICT,
    "This user is a current or former supervisor of the project and cannot be appointed as its examiner (BR-16, F-48).",
  );
}

/** Translate the BR-16 trigger backstop into the clean 409. */
function isIndependenceTriggerError(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes("CONFLICT_OF_INTEREST_VIOLATION")
  );
}

export interface ExaminerAppointmentServiceDeps {
  dependencies: CoordinatorDependencies;
}

export class ExaminerAppointmentService {
  private readonly deps: CoordinatorDependencies;

  constructor(deps: ExaminerAppointmentServiceDeps) {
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
    if (ids.length === 0) return new Map();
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

  private async institutionName(
    tx: Tx,
    institutionId: string,
  ): Promise<string> {
    const institution = await tx.institutions.findUnique({
      where: { id: institutionId },
      select: { name: true },
    });
    if (institution === null) {
      throw new AppError(
        ERROR_CODES.RESOURCE_NOT_FOUND,
        "Institution not found.",
      );
    }
    return institution.name;
  }

  private async loadPanel(
    tx: Tx,
    scope: CoordinatorScope,
    panelId: string | null,
  ): Promise<PanelRow | null> {
    if (panelId === null) return null;
    const panel = await tx.examination_panels.findFirst({
      where: {
        id: panelId,
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: {
        id: true,
        panel_name: true,
        required_examiner_count: true,
        created_at: true,
      },
    });
    if (panel === null) {
      throw validationError(
        "panel_id",
        "panel_id does not reference an examination panel in this programme and academic session scope (BR-03).",
      );
    }
    return panel;
  }

  private assertProjectExaminable(project: ProjectRow): void {
    if (
      project.lifecycle_status ===
        ProjectLifecycleStatus.RESULTS_PUBLISHED ||
      project.lifecycle_status === ProjectLifecycleStatus.COMPLETED ||
      project.result_approval_status === "PUBLISHED" ||
      project.published_at !== null
    ) {
      throw stateConflict(
        "Results for this project have been published; examiner appointments can no longer change (FR-157, BR-21).",
      );
    }
    if (
      project.result_approval_status ===
        "APPROVED_READY_FOR_PUBLICATION" ||
      project.result_approval_status ===
        "PENDING_COORDINATOR_REAPPROVAL"
    ) {
      // F-58/F-59 (Step 6): the panel is fixed once results are
      // approved; changing it would silently change the mean the
      // coordinator approved (removal already blocks, FR-157).
      throw stateConflict(
        "Examiners cannot be appointed after result approval (F-59); the approved panel is fixed.",
      );
    }
    if (
      project.lifecycle_status !==
        ProjectLifecycleStatus.FINAL_SUBMITTED &&
      project.lifecycle_status !==
        ProjectLifecycleStatus.UNDER_EXAMINATION
    ) {
      throw stateConflict(
        "Examiners can only be appointed after the final submission (project must be FINAL_SUBMITTED or UNDER_EXAMINATION).",
      );
    }
  }

  /**
   * Validate every (project, examiner) pair before any write:
   * eligibility (decision 5), independence (BR-16), no duplicate
   * ACTIVE appointment. Returns the loaded users by id.
   */
  private async validatePairs(
    tx: Tx,
    scope: CoordinatorScope,
    pairs: readonly { projectId: string; examinerUserId: string }[],
  ): Promise<Map<string, UserRow>> {
    const examinerIds = [...new Set(pairs.map((p) => p.examinerUserId))];
    const projectIds = [...new Set(pairs.map((p) => p.projectId))];
    const [users, roleRows, history, existing] = await Promise.all([
      this.loadUsers(tx, scope.institutionId, examinerIds),
      tx.user_role_assignments.findMany({
        where: {
          institution_id: scope.institutionId,
          user_id: { in: examinerIds },
          role_code: RoleCode.PROJECT_EXAMINER,
          status: "ACTIVE",
        },
        select: { user_id: true },
      }),
      tx.project_supervision_history.findMany({
        where: {
          institution_id: scope.institutionId,
          project_id: { in: projectIds },
          supervisor_user_id: { in: examinerIds },
        },
        select: { project_id: true, supervisor_user_id: true },
      }),
      tx.examiner_appointments.findMany({
        where: {
          institution_id: scope.institutionId,
          project_id: { in: projectIds },
          examiner_user_id: { in: examinerIds },
          status: ExaminerAppointmentStatus.ACTIVE,
        },
        select: { project_id: true, examiner_user_id: true },
      }),
    ]);
    const roleHolders = new Set(roleRows.map((row) => row.user_id));
    const supervised = new Set(
      history.map((row) => `${row.project_id}:${row.supervisor_user_id}`),
    );
    const alreadyAppointed = new Set(
      existing.map((row) => `${row.project_id}:${row.examiner_user_id}`),
    );

    for (const pair of pairs) {
      const user = users.get(pair.examinerUserId);
      if (user === undefined) {
        throw validationError(
          "examiner_user_ids",
          "Every examiner must reference a user in this institution.",
        );
      }
      if (user.account_status !== UserAccountStatus.ACTIVE) {
        throw validationError(
          "examiner_user_ids",
          "Every examiner's account must be ACTIVE.",
        );
      }
      if (!roleHolders.has(pair.examinerUserId)) {
        throw validationError(
          "examiner_user_ids",
          "Every examiner must currently hold the PROJECT_EXAMINER role (FR-153).",
        );
      }
      if (supervised.has(`${pair.projectId}:${pair.examinerUserId}`)) {
        throw br16Error();
      }
      if (alreadyAppointed.has(`${pair.projectId}:${pair.examinerUserId}`)) {
        throw validationError(
          "examiner_user_ids",
          "One or more examiners already hold an ACTIVE appointment on the project.",
        );
      }
    }
    return users;
  }

  /** Create appointments + PENDING assessments, audit, notify. */
  private async createAppointments(
    tx: Tx,
    input: {
      scope: CoordinatorScope;
      actor: { userId: string; activeRole: RoleCode; ip: string | null };
      pairs: readonly { projectId: string; examinerUserId: string }[];
      panel: PanelRow | null;
      users: Map<string, UserRow>;
      institutionName: string;
    },
  ): Promise<ExaminerAppointmentWire[]> {
    const { scope, panel } = input;
    const appointedAt = new Date();
    const wires: ExaminerAppointmentWire[] = [];
    const touchedProjects = new Set<string>();

    for (const pair of input.pairs) {
      let row: AppointmentRow;
      try {
        row = await tx.examiner_appointments.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            project_id: pair.projectId,
            panel_id: panel?.id ?? null,
            examiner_user_id: pair.examinerUserId,
            status: ExaminerAppointmentStatus.ACTIVE,
            appointed_by_coordinator_id: input.actor.userId,
            appointed_at: appointedAt,
          },
          select: {
            id: true,
            project_id: true,
            panel_id: true,
            examiner_user_id: true,
            status: true,
            appointed_at: true,
            removed_at: true,
          },
        });
      } catch (error) {
        if (isIndependenceTriggerError(error)) throw br16Error();
        throw error;
      }
      // FR-156: initialise the examiner assessment record.
      await tx.examiner_assessments.create({
        data: {
          institution_id: scope.institutionId,
          project_id: pair.projectId,
          examiner_appointment_id: row.id,
          examiner_user_id: pair.examinerUserId,
          status: AssessmentSubmissionStatus.PENDING,
        },
      });
      touchedProjects.add(pair.projectId);

      await appendCoordinatorAudit(
        this.deps.auditWriter.appendAuditRecord,
        tx,
        {
          scope,
          actor: input.actor,
          actionCode: AUDIT_ACTIONS.EXAMINER_APPOINTED,
          targetEntityType: "examiner_appointments",
          targetEntityId: row.id,
          projectId: pair.projectId,
          isConfidentialAcademicPayload: true,
          resultingState: {
            examiner_user_id: pair.examinerUserId,
            panel_id: panel?.id ?? null,
            status: ExaminerAppointmentStatus.ACTIVE,
            bulk_pair_count: input.pairs.length,
          },
        },
      );

      const examiner = input.users.get(pair.examinerUserId);
      if (examiner !== undefined) {
        await tx.transactional_outbox_events.create({
          data: {
            institution_id: scope.institutionId,
            event_type: EXAMINER_APPOINTMENT_NOTIFICATION_EVENT,
            aggregate_type: "project",
            aggregate_id: pair.projectId,
            payload_jsonb: {
              institution_id: scope.institutionId,
              institution_name: input.institutionName,
              email: examiner.email,
              full_name: examiner.full_name,
              programme_name: scope.programmeName,
              programme_code: scope.programmeCode,
              academic_session_label: scope.academicSessionLabel,
              deep_link_path: `/examiner/projects/${pair.projectId}`,
              project_id: pair.projectId,
            } satisfies Prisma.InputJsonObject,
          },
        });
      }
      wires.push(
        serializeAppointment(
          row,
          examiner?.full_name ?? "",
          AssessmentSubmissionStatus.PENDING,
        ),
      );
    }

    // Decision 13 + FR-158: first appointment moves the project to
    // UNDER_EXAMINATION; appointing under a panel sets the required
    // examiner count consolidation gating will read (decision 6).
    for (const projectId of touchedProjects) {
      await tx.projects.updateMany({
        where: {
          id: projectId,
          institution_id: scope.institutionId,
          lifecycle_status: ProjectLifecycleStatus.FINAL_SUBMITTED,
        },
        data: {
          lifecycle_status: ProjectLifecycleStatus.UNDER_EXAMINATION,
          updated_at: appointedAt,
        },
      });
      if (panel !== null) {
        await tx.projects.update({
          where: { id: projectId },
          data: {
            required_examiner_panel_size: panel.required_examiner_count,
            updated_at: appointedAt,
          },
        });
      }
      // F-58 (Step 6): a new appointee changes the panel mean, so
      // a live consolidation is invalidated back to
      // INCOMPLETE_ASSESSMENTS until the new examiner submits and
      // the coordinator re-consolidates.
      await invalidateConsolidationInTransaction(
        tx,
        {
          actor: input.actor,
          auditAppend: this.deps.auditWriter.appendAuditRecord,
        },
        {
          institutionId: scope.institutionId,
          projectId,
          reason: "EXAMINER_APPOINTED_AFTER_CONSOLIDATION",
        },
      );
    }
    return wires;
  }

  private async projectCounts(
    tx: Tx,
    scope: CoordinatorScope,
    projectId: string,
  ): Promise<{ required: number; active: number }> {
    const [project, active] = await Promise.all([
      tx.projects.findFirst({
        where: { id: projectId, institution_id: scope.institutionId },
        select: { required_examiner_panel_size: true },
      }),
      tx.examiner_appointments.count({
        where: {
          institution_id: scope.institutionId,
          project_id: projectId,
          status: ExaminerAppointmentStatus.ACTIVE,
        },
      }),
    ]);
    return {
      required: project?.required_examiner_panel_size ?? 1,
      active,
    };
  }

  // -----------------------------------------------------------------------
  // Panels (F-47, FR-158/FR-159)
  // -----------------------------------------------------------------------

  async createPanel(
    command: CreateExaminationPanelCommand,
  ): Promise<CreateExaminationPanelResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);

        const duplicate = await tx.examination_panels.findFirst({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            panel_name: {
              equals: command.body.panel_name,
              mode: "insensitive",
            },
          },
          select: { id: true },
        });
        if (duplicate !== null) {
          throw validationError(
            "panel_name",
            "An examination panel with this name already exists in this programme and academic session.",
          );
        }

        const panel = await tx.examination_panels.create({
          data: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            panel_name: command.body.panel_name,
            required_examiner_count: command.body.required_examiner_count,
            created_by_coordinator_id: command.actor.userId,
          },
          select: {
            id: true,
            panel_name: true,
            required_examiner_count: true,
            created_at: true,
          },
        });
        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.EXAMINATION_PANEL_CREATED,
            targetEntityType: "examination_panels",
            targetEntityId: panel.id,
            isConfidentialAcademicPayload: true,
            resultingState: {
              panel_name: panel.panel_name,
              required_examiner_count: panel.required_examiner_count,
            },
          },
        );
        return serializePanel(panel, 0);
      },
    );
  }

  async listPanels(
    command: ListExaminationPanelsCommand,
  ): Promise<ListExaminationPanelsResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const panels = await tx.examination_panels.findMany({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          orderBy: [{ created_at: "asc" }, { id: "asc" }],
          select: {
            id: true,
            panel_name: true,
            required_examiner_count: true,
            created_at: true,
          },
        });
        const grouped =
          panels.length === 0
            ? []
            : await tx.examiner_appointments.groupBy({
                by: ["panel_id"],
                where: {
                  institution_id: scope.institutionId,
                  panel_id: { in: panels.map((p) => p.id) },
                  status: ExaminerAppointmentStatus.ACTIVE,
                },
                _count: { _all: true },
              });
        const counts = new Map(
          grouped.map((row) => [row.panel_id, row._count._all]),
        );
        return {
          items: panels.map((panel) =>
            serializePanel(panel, counts.get(panel.id) ?? 0),
          ),
        };
      },
    );
  }

  // -----------------------------------------------------------------------
  // Appointment (F-46/F-48, FR-153–FR-156, FR-161)
  // -----------------------------------------------------------------------

  async appointExaminers(
    command: AppointExaminersCommand,
  ): Promise<AppointExaminersResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);

        const project = await tx.projects.findFirst({
          where: {
            id: command.projectId,
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          select: {
            id: true,
            lifecycle_status: true,
            result_approval_status: true,
            published_at: true,
            required_examiner_panel_size: true,
          },
        });
        if (project === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Project not found.",
          );
        }
        this.assertProjectExaminable(project);
        const panel = await this.loadPanel(tx, scope, command.body.panel_id);
        const pairs = command.body.examiner_user_ids.map(
          (examinerUserId) => ({
            projectId: project.id,
            examinerUserId,
          }),
        );
        const users = await this.validatePairs(tx, scope, pairs);
        const appointments = await this.createAppointments(tx, {
          scope,
          actor: command.actor,
          pairs,
          panel,
          users,
          institutionName: await this.institutionName(
            tx,
            scope.institutionId,
          ),
        });
        const counts = await this.projectCounts(tx, scope, project.id);
        return {
          appointments,
          appointed_count: appointments.length,
          required_examiner_count: counts.required,
          active_examiner_count: counts.active,
        };
      },
    );
  }

  async assignExaminer(
    command: AssignExaminerCommand,
  ): Promise<AssignExaminerResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);

        const projects = await tx.projects.findMany({
          where: {
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
            id: { in: command.body.project_ids },
          },
          select: {
            id: true,
            lifecycle_status: true,
            result_approval_status: true,
            published_at: true,
            required_examiner_panel_size: true,
          },
        });
        if (projects.length !== command.body.project_ids.length) {
          throw validationError(
            "project_ids",
            "Every project must belong to this coordinator's programme and academic session scope (BR-03).",
          );
        }
        for (const project of projects) {
          this.assertProjectExaminable(project);
        }
        const panel = await this.loadPanel(tx, scope, command.body.panel_id);
        const pairs = command.body.project_ids.map((projectId) => ({
          projectId,
          examinerUserId: command.body.examiner_user_id,
        }));
        const users = await this.validatePairs(tx, scope, pairs);
        const appointments = await this.createAppointments(tx, {
          scope,
          actor: command.actor,
          pairs,
          panel,
          users,
          institutionName: await this.institutionName(
            tx,
            scope.institutionId,
          ),
        });
        // Counts describe the first project for the bulk form; each
        // appointment row carries its own project id.
        const counts = await this.projectCounts(
          tx,
          scope,
          command.body.project_ids[0] as string,
        );
        return {
          appointments,
          appointed_count: appointments.length,
          required_examiner_count: counts.required,
          active_examiner_count: counts.active,
        };
      },
    );
  }

  async listProjectExaminers(
    command: ListProjectExaminersCommand,
  ): Promise<ListProjectExaminersResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command);
        const project = await tx.projects.findFirst({
          where: {
            id: command.projectId,
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          select: { id: true, required_examiner_panel_size: true },
        });
        if (project === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Project not found.",
          );
        }
        const rows = await tx.examiner_appointments.findMany({
          where: {
            institution_id: scope.institutionId,
            project_id: project.id,
          },
          orderBy: [{ appointed_at: "asc" }, { id: "asc" }],
          select: {
            id: true,
            project_id: true,
            panel_id: true,
            examiner_user_id: true,
            status: true,
            appointed_at: true,
            removed_at: true,
          },
        });
        const [users, assessments] = await Promise.all([
          this.loadUsers(
            tx,
            scope.institutionId,
            rows.map((row) => row.examiner_user_id),
          ),
          rows.length === 0
            ? Promise.resolve([])
            : tx.examiner_assessments.findMany({
                where: {
                  institution_id: scope.institutionId,
                  examiner_appointment_id: { in: rows.map((r) => r.id) },
                },
                select: { examiner_appointment_id: true, status: true },
              }),
        ]);
        const statusByAppointment = new Map(
          assessments.map((row) => [
            row.examiner_appointment_id,
            row.status,
          ]),
        );
        return {
          project_id: project.id,
          required_examiner_count: project.required_examiner_panel_size,
          active_examiner_count: rows.filter(
            (row) => row.status === ExaminerAppointmentStatus.ACTIVE,
          ).length,
          appointments: rows.map((row) =>
            serializeAppointment(
              row,
              users.get(row.examiner_user_id)?.full_name ?? "",
              statusByAppointment.get(row.id) ?? null,
            ),
          ),
        };
      },
    );
  }

  // -----------------------------------------------------------------------
  // Removal (FR-157, decision 7)
  // -----------------------------------------------------------------------

  async removeExaminer(
    command: RemoveExaminerCommand,
  ): Promise<RemoveExaminerResult> {
    assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command);
        assertExaminationScopeWritable(scope);

        const project = await tx.projects.findFirst({
          where: {
            id: command.projectId,
            institution_id: scope.institutionId,
            programme_id: scope.programmeId,
            academic_session_id: scope.academicSessionId,
          },
          select: {
            id: true,
            lifecycle_status: true,
            result_approval_status: true,
            published_at: true,
            required_examiner_panel_size: true,
          },
        });
        if (project === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Project not found.",
          );
        }
        const appointment = await tx.examiner_appointments.findFirst({
          where: {
            id: command.examinerAppointmentId,
            institution_id: scope.institutionId,
            project_id: project.id,
          },
          select: {
            id: true,
            project_id: true,
            panel_id: true,
            examiner_user_id: true,
            status: true,
            appointed_at: true,
            removed_at: true,
          },
        });
        if (appointment === null) {
          throw new AppError(
            ERROR_CODES.RESOURCE_NOT_FOUND,
            "Examiner appointment not found.",
          );
        }
        if (appointment.status !== ExaminerAppointmentStatus.ACTIVE) {
          throw stateConflict(
            "This examiner appointment has already been removed.",
          );
        }
        if (
          project.lifecycle_status ===
            ProjectLifecycleStatus.RESULTS_PUBLISHED ||
          project.lifecycle_status === ProjectLifecycleStatus.COMPLETED ||
          project.result_approval_status === "APPROVED_READY_FOR_PUBLICATION" ||
          project.result_approval_status ===
            "PENDING_COORDINATOR_REAPPROVAL" ||
          project.result_approval_status === "PUBLISHED" ||
          project.published_at !== null
        ) {
          throw stateConflict(
            "Examiners cannot be removed after result approval or publication (FR-157).",
          );
        }
        const assessment = await tx.examiner_assessments.findFirst({
          where: {
            institution_id: scope.institutionId,
            examiner_appointment_id: appointment.id,
          },
          select: { id: true, status: true },
        });
        if (
          assessment !== null &&
          assessment.status !== AssessmentSubmissionStatus.PENDING &&
          assessment.status !== AssessmentSubmissionStatus.DRAFT
        ) {
          throw stateConflict(
            "This examiner has already submitted an assessment and cannot be removed (decision 7).",
          );
        }

        const removedAt = new Date();
        let updated: AppointmentRow;
        try {
          updated = await tx.examiner_appointments.update({
            where: { id: appointment.id },
            data: {
              status: ExaminerAppointmentStatus.REMOVED,
              removed_at: removedAt,
              removal_reason: command.body.reason,
            },
            select: {
              id: true,
              project_id: true,
              panel_id: true,
              examiner_user_id: true,
              status: true,
              appointed_at: true,
              removed_at: true,
            },
          });
        } catch (error) {
          if (isIndependenceTriggerError(error)) throw br16Error();
          throw error;
        }
        // Decision 7: removal before submit discards the draft.
        if (assessment !== null) {
          await tx.examiner_assessments.delete({
            where: { id: assessment.id },
          });
        }

        await appendCoordinatorAudit(
          this.deps.auditWriter.appendAuditRecord,
          tx,
          {
            scope,
            actor: command.actor,
            actionCode: AUDIT_ACTIONS.EXAMINER_REMOVED,
            targetEntityType: "examiner_appointments",
            targetEntityId: appointment.id,
            projectId: project.id,
            isConfidentialAcademicPayload: true,
            previousState: {
              status: ExaminerAppointmentStatus.ACTIVE,
              assessment_status: assessment?.status ?? null,
            },
            resultingState: {
              examiner_user_id: appointment.examiner_user_id,
              status: ExaminerAppointmentStatus.REMOVED,
            },
            justificationReason: command.body.reason,
          },
        );

        const users = await this.loadUsers(tx, scope.institutionId, [
          appointment.examiner_user_id,
        ]);
        const examiner = users.get(appointment.examiner_user_id);
        if (examiner !== undefined) {
          await tx.transactional_outbox_events.create({
            data: {
              institution_id: scope.institutionId,
              event_type: EXAMINER_REMOVAL_NOTIFICATION_EVENT,
              aggregate_type: "project",
              aggregate_id: project.id,
              payload_jsonb: {
                institution_id: scope.institutionId,
                institution_name: await this.institutionName(
                  tx,
                  scope.institutionId,
                ),
                email: examiner.email,
                full_name: examiner.full_name,
                programme_name: scope.programmeName,
                programme_code: scope.programmeCode,
                academic_session_label: scope.academicSessionLabel,
                deep_link_path: "/examiner/projects",
                project_id: project.id,
              } satisfies Prisma.InputJsonObject,
            },
          });
        }
        return serializeAppointment(
          updated,
          examiner?.full_name ?? "",
          null,
        );
      },
    );
  }
}
