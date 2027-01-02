import {
  LatePenaltyCalculationMode,
  ProjectLifecycleStatus,
  ResultApprovalStatus,
  RoleCode,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { AUDIT_ACTIONS } from "../../infrastructure/audit/audit-writer.js";
import { LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT } from "../../infrastructure/outbox/outbox-events.js";
import { appendScopedAudit } from "../coordinator/coordinator-audit.js";
import {
  assertCoordinatorCommand,
  assertCoordinatorScopeWritable,
  loadCoordinatorScope,
} from "../coordinator/coordinator-scope.js";
import type { CoordinatorScope } from "../coordinator/coordinator.types.js";
import { acquireInstitutionLifecycleLock } from "../institution/institution-capacity.js";
import { AssessmentStructureService } from "./assessment-structure.service.js";
import { handleLatePenaltyOverriddenInTransaction } from "./consolidation-engine.js";
import type { WorkspaceDependencies } from "./document.service.js";
import {
  deriveOverrideStatus,
  formatTenThousandths,
  normalizeDecimal4dp,
  parseDecimalToTenThousandths,
} from "./late-penalty-calculation.js";
import type {
  GetLatePenaltyPolicyCommand,
  LatePenaltyPolicyWire,
  LatePenaltyWire,
  OverrideLatePenaltyCommand,
  UpdateLatePenaltyPolicyCommand,
} from "./late-penalty.types.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Late penalties (F-44, FR-148–FR-152, BR-14, OD-05), Slice 5 Step 7.
 *
 * Policy is per Programme+Session, resolved from the coordinator
 * appointment only (BR-03); unconfigured scopes read back the
 * disabled/advisory zero default (`is_configured=false`) so no
 * institution gets surprise deductions (decision 17). Calculation
 * runs in the Step 3 submission transaction
 * (late-penalty-calculation.ts); rule changes are non-retroactive —
 * existing penalty rows change only via justified override
 * (FR-150). Overrides are coordinator-of-scope only, require a
 * 10–1,000-char justification (AC-F44-03), may not exceed the
 * calculated penalty, and are blocked once results are published
 * (BR-21, same detection as Step 3 submissions). Re-override is
 * allowed with a fresh justification; every override audits the
 * previous effective value (FR-151/AC-F44-02) and notifies all
 * project students via the outbox (summary + deep link only, never
 * the justification text, FR-248).
 *
 * Writes use the coordinator scope guard (UPCOMING+ACTIVE writable,
 * CLOSED read-only 409, archived programme 409 — decision 20);
 * reads stay open in CLOSED sessions. IA/PA are PEP-denied on the
 * confidential prefixes and denied again here by role/scope.
 */

interface PolicyRow {
  id: string;
  penalties_enabled: boolean;
  grace_buffer_minutes: number;
  calculation_mode: string;
  penalty_rate_per_unit: { toString(): string };
  max_penalty_cap: { toString(): string };
  updated_by_coordinator_id: string;
  updated_at: Date;
}

const POLICY_SELECT = {
  id: true,
  penalties_enabled: true,
  grace_buffer_minutes: true,
  calculation_mode: true,
  penalty_rate_per_unit: true,
  max_penalty_cap: true,
  updated_by_coordinator_id: true,
  updated_at: true,
} as const;

interface PenaltyRow {
  id: string;
  project_id: string;
  submission_version_id: string;
  late_duration_minutes: number;
  calculated_penalty_marks: { toString(): string };
  is_overridden: boolean;
  overridden_penalty_marks: { toString(): string } | null;
  effective_penalty_marks: { toString(): string };
  override_reason: string | null;
  overridden_by_coordinator_id: string | null;
  overridden_at: Date | null;
  created_at: Date;
}

const PENALTY_SELECT = {
  id: true,
  project_id: true,
  submission_version_id: true,
  late_duration_minutes: true,
  calculated_penalty_marks: true,
  is_overridden: true,
  overridden_penalty_marks: true,
  effective_penalty_marks: true,
  override_reason: true,
  overridden_by_coordinator_id: true,
  overridden_at: true,
  created_at: true,
} as const;

const DEFAULT_POLICY = {
  penalties_enabled: false,
  grace_buffer_minutes: 0,
  calculation_mode: LatePenaltyCalculationMode.DISABLED_ADVISORY_ONLY,
  penalty_rate_per_unit: "0.0000",
  max_penalty_cap: "0.0000",
} as const;

function penaltyNotFound(): AppError {
  // Cross-scope and unknown penalty ids are indistinguishable 404s.
  return new AppError(ERROR_CODES.RESOURCE_NOT_FOUND, "Late penalty not found.");
}

export class LatePenaltyService {
  private readonly deps: WorkspaceDependencies;
  private readonly structureService: AssessmentStructureService;

  constructor(options: { dependencies: WorkspaceDependencies }) {
    this.deps = options.dependencies;
    this.structureService = new AssessmentStructureService({
      dependencies: options.dependencies,
    });
  }

  private assertCoordinatorCommand(command: WorkspaceCommandBase): string {
    if (
      command.tenantContext.isPlatformAdmin ||
      command.tenantContext.institutionId !== command.institutionId ||
      command.actor.activeRole !== RoleCode.PROJECT_COORDINATOR ||
      command.appointmentId === null
    ) {
      throw new AppError(
        ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
        "Late-penalty routes require an active PROJECT_COORDINATOR role bound to one appointment (BR-03).",
      );
    }
    assertCoordinatorCommand({
      institutionId: command.institutionId,
      appointmentId: command.appointmentId,
      tenantContext: command.tenantContext,
    });
    return command.appointmentId;
  }

  private async loadScope(
    tx: Tx,
    command: WorkspaceCommandBase,
    appointmentId: string,
  ): Promise<CoordinatorScope> {
    return loadCoordinatorScope(tx, {
      institutionId: command.institutionId,
      appointmentId,
      coordinatorUserId: command.actor.userId,
    });
  }

  private async findPolicy(
    tx: Tx,
    scope: CoordinatorScope,
  ): Promise<PolicyRow | null> {
    return tx.late_penalty_rules.findFirst({
      where: {
        institution_id: scope.institutionId,
        programme_id: scope.programmeId,
        academic_session_id: scope.academicSessionId,
      },
      select: POLICY_SELECT,
    });
  }

  private policyWire(
    scope: CoordinatorScope,
    row: PolicyRow | null,
  ): LatePenaltyPolicyWire {
    return {
      programme_id: scope.programmeId,
      programme_name: scope.programmeName,
      programme_code: scope.programmeCode,
      academic_session_id: scope.academicSessionId,
      academic_session_label: scope.academicSessionLabel,
      academic_session_status: scope.academicSessionStatus,
      is_configured: row !== null,
      penalties_enabled: row?.penalties_enabled ?? DEFAULT_POLICY.penalties_enabled,
      grace_buffer_minutes:
        row?.grace_buffer_minutes ?? DEFAULT_POLICY.grace_buffer_minutes,
      calculation_mode: (row?.calculation_mode ??
        DEFAULT_POLICY.calculation_mode) as LatePenaltyCalculationMode,
      penalty_rate_per_unit:
        row === null
          ? DEFAULT_POLICY.penalty_rate_per_unit
          : normalizeDecimal4dp(row.penalty_rate_per_unit.toString()),
      max_penalty_cap:
        row === null
          ? DEFAULT_POLICY.max_penalty_cap
          : normalizeDecimal4dp(row.max_penalty_cap.toString()),
      updated_by_coordinator_id: row?.updated_by_coordinator_id ?? null,
      updated_at_utc: row?.updated_at.toISOString() ?? null,
    };
  }

  private policySnapshot(wire: LatePenaltyPolicyWire) {
    return {
      is_configured: wire.is_configured,
      penalties_enabled: wire.penalties_enabled,
      grace_buffer_minutes: wire.grace_buffer_minutes,
      calculation_mode: wire.calculation_mode,
      penalty_rate_per_unit: wire.penalty_rate_per_unit,
      max_penalty_cap: wire.max_penalty_cap,
    };
  }

  /** `GET /coordinator/late-penalty-policy` (FR-148/FR-152). */
  async getPolicy(
    command: GetLatePenaltyPolicyCommand,
  ): Promise<LatePenaltyPolicyWire> {
    const appointmentId = this.assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        const scope = await this.loadScope(tx, command, appointmentId);
        // Reads stay open in CLOSED sessions (decision 20).
        const row = await this.findPolicy(tx, scope);
        return this.policyWire(scope, row);
      },
    );
  }

  /**
   * `PUT /coordinator/late-penalty-policy` (FR-148): full
   * replacement, one row per scope. An identical PUT against an
   * existing row is a no-op (no audit, no timestamp change); a
   * first PUT equal to the default still creates the row, flipping
   * `is_configured`. Existing penalty rows are never touched
   * (non-retroactive, decision 17).
   */
  async updatePolicy(
    command: UpdateLatePenaltyPolicyCommand,
  ): Promise<LatePenaltyPolicyWire> {
    const appointmentId = this.assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command, appointmentId);
        assertCoordinatorScopeWritable(scope);
        const existing = await this.findPolicy(tx, scope);
        const previous = this.policyWire(scope, existing);
        const next = {
          penalties_enabled: command.body.penalties_enabled,
          grace_buffer_minutes: command.body.grace_buffer_minutes,
          calculation_mode: command.body.calculation_mode,
          penalty_rate_per_unit: normalizeDecimal4dp(
            command.body.penalty_rate_per_unit,
          ),
          max_penalty_cap: normalizeDecimal4dp(command.body.max_penalty_cap),
        };
        if (
          existing !== null &&
          previous.penalties_enabled === next.penalties_enabled &&
          previous.grace_buffer_minutes === next.grace_buffer_minutes &&
          previous.calculation_mode === next.calculation_mode &&
          previous.penalty_rate_per_unit === next.penalty_rate_per_unit &&
          previous.max_penalty_cap === next.max_penalty_cap
        ) {
          return previous;
        }
        const now = new Date();
        const row =
          existing === null
            ? await tx.late_penalty_rules.create({
                data: {
                  institution_id: scope.institutionId,
                  programme_id: scope.programmeId,
                  academic_session_id: scope.academicSessionId,
                  ...next,
                  updated_by_coordinator_id: command.actor.userId,
                  updated_at: now,
                },
                select: POLICY_SELECT,
              })
            : await tx.late_penalty_rules.update({
                where: { id: existing.id },
                data: {
                  ...next,
                  updated_by_coordinator_id: command.actor.userId,
                  updated_at: now,
                },
                select: POLICY_SELECT,
              });
        const resulting = this.policyWire(scope, row);
        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: scope.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.LATE_PENALTY_POLICY_UPDATED,
          targetEntityType: "late_penalty_rule",
          targetEntityId: row.id,
          previousState: this.policySnapshot(previous),
          resultingState: this.policySnapshot(resulting),
        });
        return resulting;
      },
    );
  }

  /**
   * `POST /coordinator/late-penalties/{penalty_id}/override`
   * (FR-150): waive or adjust with mandatory justification.
   * Re-override is allowed with a fresh justification; the audit
   * records the previous effective value each time (FR-151).
   */
  async overridePenalty(
    command: OverrideLatePenaltyCommand,
  ): Promise<LatePenaltyWire> {
    const appointmentId = this.assertCoordinatorCommand(command);
    return this.deps.runInTenantTransaction(
      command.tenantContext,
      async (tx) => {
        await acquireInstitutionLifecycleLock(tx, command.institutionId);
        const scope = await this.loadScope(tx, command, appointmentId);
        assertCoordinatorScopeWritable(scope);

        const penalty = await tx.project_late_penalties.findFirst({
          where: {
            id: command.penaltyId,
            institution_id: command.institutionId,
          },
          select: PENALTY_SELECT,
        });
        if (penalty === null) {
          throw penaltyNotFound();
        }
        const project = await tx.projects.findFirst({
          where: {
            id: penalty.project_id,
            institution_id: command.institutionId,
          },
          select: {
            programme_id: true,
            academic_session_id: true,
            lifecycle_status: true,
            result_approval_status: true,
            published_at: true,
          },
        });
        if (
          project === null ||
          project.programme_id !== scope.programmeId ||
          project.academic_session_id !== scope.academicSessionId
        ) {
          throw penaltyNotFound();
        }
        // Published detection mirrors Step 3 submissions (FR-145).
        const resultsPublished =
          project.published_at !== null ||
          project.result_approval_status === ResultApprovalStatus.PUBLISHED ||
          project.lifecycle_status ===
            ProjectLifecycleStatus.RESULTS_PUBLISHED ||
          project.lifecycle_status === ProjectLifecycleStatus.COMPLETED;
        if (resultsPublished) {
          throw new AppError(
            ERROR_CODES.BR_21_ASSESSMENT_LOCKED_POST_PUBLICATION,
            "Results are published for this project; late penalties are locked (FR-150).",
          );
        }

        const calculated = parseDecimalToTenThousandths(
          penalty.calculated_penalty_marks.toString(),
        );
        const overridden =
          command.body.override_action === "WAIVE_COMPLETELY"
            ? 0
            : parseDecimalToTenThousandths(
                command.body.overridden_penalty_marks as string,
              );
        if (overridden > calculated) {
          throw new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            "The overridden penalty cannot exceed the calculated penalty (FR-150).",
            [
              {
                field: "overridden_penalty_marks",
                message:
                  "Must be between 0.0000 and the calculated penalty.",
              },
            ],
          );
        }

        const version = await tx.submission_versions.findFirst({
          where: {
            id: penalty.submission_version_id,
            institution_id: command.institutionId,
          },
          select: { milestone_id: true, version_number: true },
        });
        const milestone =
          version === null
            ? null
            : await tx.programme_milestones.findFirst({
                where: {
                  id: version.milestone_id,
                  institution_id: command.institutionId,
                },
                select: { title: true },
              });

        const now = new Date();
        const updated = await tx.project_late_penalties.update({
          where: { id: penalty.id },
          data: {
            is_overridden: true,
            overridden_penalty_marks: formatTenThousandths(overridden),
            effective_penalty_marks: formatTenThousandths(overridden),
            override_reason: command.body.justification,
            overridden_by_coordinator_id: command.actor.userId,
            overridden_at: now,
          },
          select: PENALTY_SELECT,
        });

        await appendScopedAudit(this.deps.auditWriter.appendAuditRecord, tx, {
          institutionId: scope.institutionId,
          programmeId: scope.programmeId,
          academicSessionId: scope.academicSessionId,
          projectId: penalty.project_id,
          actor: command.actor,
          actionCode: AUDIT_ACTIONS.LATE_PENALTY_OVERRIDDEN,
          targetEntityType: "project_late_penalty",
          targetEntityId: penalty.id,
          previousState: {
            calculated_penalty_marks: normalizeDecimal4dp(
              penalty.calculated_penalty_marks.toString(),
            ),
            overridden_penalty_marks:
              penalty.overridden_penalty_marks === null
                ? null
                : normalizeDecimal4dp(
                    penalty.overridden_penalty_marks.toString(),
                  ),
            effective_penalty_marks: normalizeDecimal4dp(
              penalty.effective_penalty_marks.toString(),
            ),
            is_overridden: penalty.is_overridden,
            override_status: deriveOverrideStatus(penalty),
          },
          resultingState: {
            calculated_penalty_marks: normalizeDecimal4dp(
              updated.calculated_penalty_marks.toString(),
            ),
            overridden_penalty_marks: formatTenThousandths(overridden),
            effective_penalty_marks: formatTenThousandths(overridden),
            is_overridden: true,
            override_status: deriveOverrideStatus(updated),
            override_action: command.body.override_action,
          },
          // Coordinator justification is audited (AC-F44-02); it is
          // never emailed (FR-248).
          justificationReason: command.body.justification,
          isConfidentialAcademicPayload: true,
        });

        // F-58 (Step 6): an override recalculates a live
        // consolidation (F-44 post-action); an approved project
        // flips to re-approval. No-op before consolidation.
        await handleLatePenaltyOverriddenInTransaction(
          tx,
          {
            actor: command.actor,
            auditAppend: this.deps.auditWriter.appendAuditRecord,
            structureService: this.structureService,
          },
          {
            institutionId: command.institutionId,
            projectId: penalty.project_id,
          },
        );

        await this.notifyStudents(tx, command, scope, {
          projectId: penalty.project_id,
          penaltyId: penalty.id,
          milestoneTitle: milestone?.title ?? "Milestone",
        });

        return this.penaltyWire(updated, version, milestone?.title ?? "");
      },
    );
  }

  private penaltyWire(
    row: PenaltyRow,
    version: { milestone_id: string; version_number: number } | null,
    milestoneTitle: string,
  ): LatePenaltyWire {
    return {
      id: row.id,
      project_id: row.project_id,
      submission_version_id: row.submission_version_id,
      milestone_id: version?.milestone_id ?? "",
      milestone_title: milestoneTitle,
      version_number: version?.version_number ?? 0,
      late_duration_minutes: row.late_duration_minutes,
      calculated_penalty_marks: normalizeDecimal4dp(
        row.calculated_penalty_marks.toString(),
      ),
      overridden_penalty_marks:
        row.overridden_penalty_marks === null
          ? null
          : normalizeDecimal4dp(row.overridden_penalty_marks.toString()),
      effective_penalty_marks: normalizeDecimal4dp(
        row.effective_penalty_marks.toString(),
      ),
      is_overridden: row.is_overridden,
      override_status: deriveOverrideStatus(row),
      override_reason: row.override_reason,
      overridden_by_coordinator_id: row.overridden_by_coordinator_id,
      overridden_at_utc: row.overridden_at?.toISOString() ?? null,
      created_at_utc: row.created_at.toISOString(),
    };
  }

  /** Summary + deep link only; no justification or marks (FR-248). */
  private async notifyStudents(
    tx: Tx,
    command: WorkspaceCommandBase,
    scope: CoordinatorScope,
    input: { projectId: string; penaltyId: string; milestoneTitle: string },
  ): Promise<void> {
    const institution = await tx.institutions.findFirst({
      where: { id: command.institutionId },
      select: { name: true },
    });
    if (institution === null) return;
    const registrations = await tx.student_project_registrations.findMany({
      where: {
        institution_id: command.institutionId,
        project_id: input.projectId,
      },
      select: { student_user_id: true },
    });
    const userIds = [...new Set(registrations.map((r) => r.student_user_id))];
    if (userIds.length === 0) return;
    const users = await tx.users.findMany({
      where: { id: { in: userIds }, institution_id: command.institutionId },
      select: { email: true, full_name: true },
    });
    for (const user of users) {
      await tx.transactional_outbox_events.create({
        data: {
          institution_id: command.institutionId,
          event_type: LATE_PENALTY_OVERRIDE_NOTIFICATION_EVENT,
          aggregate_type: "project_late_penalty",
          aggregate_id: input.penaltyId,
          payload_jsonb: {
            institution_id: command.institutionId,
            institution_name: institution.name,
            email: user.email,
            full_name: user.full_name,
            programme_name: scope.programmeName,
            programme_code: scope.programmeCode,
            academic_session_label: scope.academicSessionLabel,
            deep_link_path: `/projects/${input.projectId}/workspace`,
            project_id: input.projectId,
            milestone_title: input.milestoneTitle,
          } satisfies Prisma.InputJsonObject,
        },
      });
    }
  }
}
