import { defenceScheduleDtoSchema } from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  createDefenceScheduleBodySchema,
  updateDefenceScheduleBodySchema,
} from "../../../modules/coordinator/schemas/defence-schedule.schemas.js";

const UUID = "0193f2a0-0000-7000-8000-000000000001";
const UUID2 = "0193f2a0-0000-7000-8000-000000000002";

const validCreate = {
  project_id: UUID,
  defence_date: "2027-05-20",
  start_time: "2027-05-20T10:00:00+01:00",
  end_time: "2027-05-20T10:45:00+01:00",
  venue_location: "  Engineering Lecture Theatre 2 ",
};

describe("defence schedule schemas (F-49)", () => {
  it("create: trims venue, defaults panel/instructions null", () => {
    expect(createDefenceScheduleBodySchema.parse(validCreate)).toEqual({
      project_id: UUID,
      panel_id: null,
      defence_date: "2027-05-20",
      start_time: "2027-05-20T10:00:00+01:00",
      end_time: "2027-05-20T10:45:00+01:00",
      venue_location: "Engineering Lecture Theatre 2",
      instructions_notes: null,
    });
    expect(
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        panel_id: UUID2,
        instructions_notes: "  Bring printed copies  ",
      }).instructions_notes,
    ).toBe("Bring printed copies");
    expect(
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        instructions_notes: "   ",
      }).instructions_notes,
    ).toBeNull();
  });

  it("create: scope smuggling, short venue, bad date/instant rejected", () => {
    expect(() =>
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        programme_id: UUID2,
      }),
    ).toThrow();
    expect(() =>
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        institution_id: UUID2,
      }),
    ).toThrow();
    expect(() =>
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        venue_location: "AB",
      }),
    ).toThrow();
    expect(() =>
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        venue_location: "x".repeat(251),
      }),
    ).toThrow();
    expect(() =>
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        defence_date: "2027-02-30",
      }),
    ).toThrow();
    expect(() =>
      createDefenceScheduleBodySchema.parse({
        ...validCreate,
        start_time: "2027-05-20T10:00:00",
      }),
    ).toThrow();
  });

  it("patch: at least one field, project move and scope rejected", () => {
    expect(
      updateDefenceScheduleBodySchema.parse({ venue_location: "Computer Lab 1" }),
    ).toEqual({ venue_location: "Computer Lab 1" });
    expect(updateDefenceScheduleBodySchema.parse({ panel_id: null })).toEqual({
      panel_id: null,
    });
    expect(() => updateDefenceScheduleBodySchema.parse({})).toThrow();
    expect(() =>
      updateDefenceScheduleBodySchema.parse({ project_id: UUID }),
    ).toThrow();
    expect(() =>
      updateDefenceScheduleBodySchema.parse({ status: "COMPLETED" }),
    ).toThrow();
  });

  it("shared DTO: strict, warnings and redacted venue accepted", () => {
    const dto = {
      schedule_id: UUID,
      project_id: UUID2,
      panel_id: null,
      defence_date: "2027-05-20",
      start_time_utc: "2027-05-20T09:00:00.000Z",
      end_time_utc: "2027-05-20T09:45:00.000Z",
      institution_timezone: "Africa/Lagos",
      start_display: "20 May 2027, 10:00 WAT (Africa/Lagos)",
      end_display: "20 May 2027, 10:45 WAT (Africa/Lagos)",
      venue_location: null,
      instructions_notes: null,
      status: "SCHEDULED",
      warnings: [
        {
          code: "VENUE_OVERLAP",
          message: "Another defence overlaps at this venue.",
          conflicting_schedule_id: UUID,
          conflicting_project_id: UUID2,
        },
      ],
      created_at: "2027-01-02T00:00:00.000Z",
      updated_at: "2027-01-02T00:00:00.000Z",
    };
    expect(defenceScheduleDtoSchema.parse(dto)).toEqual(dto);
    expect(() =>
      defenceScheduleDtoSchema.parse({ ...dto, extra: true }),
    ).toThrow();
  });
});
