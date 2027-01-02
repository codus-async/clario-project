import type {
  AcademicSessionStatus,
  LatePenaltyCalculationMode,
  LatePenaltyOverrideStatus,
} from "@clario/shared-contracts";

import type {
  OverrideLatePenaltyBody,
  UpdateLatePenaltyPolicyBody,
} from "./late-penalty.schemas.js";
import type { WorkspaceCommandBase } from "./workspace.types.js";

/**
 * F-44 wire types (Slice 5 Step 7). Snake_case mirror of the shared
 * DTOs; NUMERIC(10,4) values are decimal strings, never floats.
 * `is_configured=false` is the unconfigured default: disabled/
 * advisory with zero deduction until a coordinator configures a
 * rule (OD-05, decision 17).
 */

export interface LatePenaltyPolicyWire {
  programme_id: string;
  programme_name: string;
  programme_code: string;
  academic_session_id: string;
  academic_session_label: string;
  academic_session_status: AcademicSessionStatus;
  is_configured: boolean;
  penalties_enabled: boolean;
  grace_buffer_minutes: number;
  calculation_mode: LatePenaltyCalculationMode;
  penalty_rate_per_unit: string;
  max_penalty_cap: string;
  updated_by_coordinator_id: string | null;
  updated_at_utc: string | null;
}

export interface LatePenaltyWire {
  id: string;
  project_id: string;
  submission_version_id: string;
  milestone_id: string;
  milestone_title: string;
  version_number: number;
  /** Deadline-exact minutes (F-43); grace is not subtracted here. */
  late_duration_minutes: number;
  calculated_penalty_marks: string;
  overridden_penalty_marks: string | null;
  effective_penalty_marks: string;
  is_overridden: boolean;
  override_status: LatePenaltyOverrideStatus;
  override_reason: string | null;
  overridden_by_coordinator_id: string | null;
  overridden_at_utc: string | null;
  created_at_utc: string;
}

export type GetLatePenaltyPolicyCommand = WorkspaceCommandBase;

export interface UpdateLatePenaltyPolicyCommand
  extends WorkspaceCommandBase {
  body: UpdateLatePenaltyPolicyBody;
}

export interface OverrideLatePenaltyCommand extends WorkspaceCommandBase {
  penaltyId: string;
  body: OverrideLatePenaltyBody;
}
