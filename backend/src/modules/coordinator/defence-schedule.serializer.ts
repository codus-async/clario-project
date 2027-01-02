import type {
  DefenceScheduleDto,
  DefenceScheduleListDto,
  DefenceScheduleStatus,
  DefenceScheduleWarning,
} from "@clario/shared-contracts";

import { formatDeadlineDisplay } from "./milestone.serializer.js";

/**
 * F-49 wire serializers (Slice 6 Step 2, FR-165–FR-168). UTC instants
 * plus institution-timezone display renderings (milestone pattern).
 * The coordinator workspace variant redacts venue/instructions
 * (metadata-only, decision 6) via `redactVenueAndInstructions`;
 * student/supervisor workspace and coordinator schedule surfaces
 * carry them in full.
 */

export interface DefenceScheduleWire extends DefenceScheduleDto {}
export interface DefenceScheduleListWire extends DefenceScheduleListDto {}

export interface DefenceScheduleRow {
  id: string;
  project_id: string;
  panel_id: string | null;
  defence_date: Date;
  start_time_utc: Date;
  end_time_utc: Date;
  venue_location: string;
  instructions_notes: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export function serializeDefenceSchedule(
  row: DefenceScheduleRow,
  institutionTimezone: string,
  warnings: DefenceScheduleWarning[] = [],
  options: { redactVenueAndInstructions?: boolean } = {},
): DefenceScheduleWire {
  const redact = options.redactVenueAndInstructions ?? false;
  return {
    schedule_id: row.id,
    project_id: row.project_id,
    panel_id: row.panel_id,
    defence_date: row.defence_date.toISOString().slice(0, 10),
    start_time_utc: row.start_time_utc.toISOString(),
    end_time_utc: row.end_time_utc.toISOString(),
    institution_timezone: institutionTimezone,
    start_display: formatDeadlineDisplay(
      row.start_time_utc,
      institutionTimezone,
    ),
    end_display: formatDeadlineDisplay(row.end_time_utc, institutionTimezone),
    venue_location: redact ? null : row.venue_location,
    instructions_notes: redact ? null : row.instructions_notes,
    status: row.status as DefenceScheduleStatus,
    warnings,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
