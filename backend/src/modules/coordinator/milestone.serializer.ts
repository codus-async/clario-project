import type {
  AcademicSessionStatus,
  AllowedFileExtension,
  MilestoneType,
} from "@clario/shared-contracts";

/**
 * F-29/F-30 wire shapes (REST Module C): snake_case mirrors of the
 * shared milestone DTO. The DB stores one
 * `description_and_requirements` text (no separate description /
 * requirements columns), so the wire carries that field verbatim.
 * Every deadline carries the institution timezone label (FR-094)
 * plus a display rendering in that timezone; storage stays UTC.
 */

export interface ProgrammeMilestoneWire {
  milestone_id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  sequence_number: number;
  title: string;
  milestone_type: MilestoneType;
  description_and_requirements: string;
  permitted_extensions: AllowedFileExtension[];
  deadline_utc: string;
  institution_timezone: string;
  deadline_display: string;
  /** Per-project state rows materialised for this milestone. */
  project_states_count: number;
  created_at: string;
  updated_at: string;
}

export interface CoordinatorMilestoneListWire {
  programme_id: string;
  programme_name: string;
  programme_code: string;
  academic_session_id: string;
  academic_session_label: string;
  academic_session_status: AcademicSessionStatus;
  institution_timezone: string;
  project_guidelines_markdown: string | null;
  milestones: ProgrammeMilestoneWire[];
}

export interface MilestoneMutationWire extends ProgrammeMilestoneWire {
  /** States whose effective deadline moved with a deadline change. */
  project_states_deadline_updated: number;
}

export interface ProgrammeGuidelinesWire {
  programme_id: string;
  project_guidelines_markdown: string | null;
}

export interface MilestoneRow {
  id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  sequence_number: number;
  title: string;
  milestone_type: string;
  description_and_requirements: string;
  permitted_extensions: string[];
  programme_deadline_utc: Date;
  created_at: Date;
  updated_at: Date;
}

/** Human deadline rendering in the institution timezone (FR-094). */
export function formatDeadlineDisplay(
  deadlineUtc: Date,
  institutionTimezone: string,
): string {
  const formatted = new Intl.DateTimeFormat("en-GB", {
    timeZone: institutionTimezone,
    year: "numeric",
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  }).format(deadlineUtc);
  return `${formatted} (${institutionTimezone})`;
}

export function serializeMilestone(
  row: MilestoneRow,
  institutionTimezone: string,
  projectStatesCount: number,
): ProgrammeMilestoneWire {
  return {
    milestone_id: row.id,
    institution_id: row.institution_id,
    programme_id: row.programme_id,
    academic_session_id: row.academic_session_id,
    sequence_number: row.sequence_number,
    title: row.title,
    milestone_type: row.milestone_type as MilestoneType,
    description_and_requirements: row.description_and_requirements,
    permitted_extensions: row.permitted_extensions as AllowedFileExtension[],
    deadline_utc: row.programme_deadline_utc.toISOString(),
    institution_timezone: institutionTimezone,
    deadline_display: formatDeadlineDisplay(
      row.programme_deadline_utc,
      institutionTimezone,
    ),
    project_states_count: projectStatesCount,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
