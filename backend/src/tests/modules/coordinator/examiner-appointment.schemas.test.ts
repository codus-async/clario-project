import { describe, expect, it } from "vitest";

import {
  appointExaminersBodySchema,
  assignExaminerBodySchema,
  createExaminationPanelBodySchema,
  removeExaminerBodySchema,
} from "../../../modules/coordinator/schemas/examiner-appointment.schemas.js";

const UUID = "0193f2a0-0000-7000-8000-000000000001";
const UUID2 = "0193f2a0-0000-7000-8000-000000000002";

describe("examiner appointment schemas (F-46–F-48)", () => {
  it("panel: name trimmed, count bounded, scope smuggling rejected", () => {
    expect(
      createExaminationPanelBodySchema.parse({
        panel_name: "  Panel A ",
        required_examiner_count: 3,
      }),
    ).toEqual({ panel_name: "Panel A", required_examiner_count: 3 });
    expect(() =>
      createExaminationPanelBodySchema.parse({
        panel_name: "Panel A",
        required_examiner_count: 0,
      }),
    ).toThrow();
    expect(() =>
      createExaminationPanelBodySchema.parse({
        panel_name: "Panel A",
        required_examiner_count: 1,
        programme_id: UUID,
      }),
    ).toThrow();
  });

  it("appoint: duplicates rejected, panel defaults null", () => {
    expect(
      appointExaminersBodySchema.parse({ examiner_user_ids: [UUID, UUID2] }),
    ).toEqual({ examiner_user_ids: [UUID, UUID2], panel_id: null });
    expect(() =>
      appointExaminersBodySchema.parse({ examiner_user_ids: [UUID, UUID] }),
    ).toThrow();
    expect(() =>
      appointExaminersBodySchema.parse({ examiner_user_ids: [] }),
    ).toThrow();
  });

  it("assign-examiner bulk: duplicate projects rejected", () => {
    expect(() =>
      assignExaminerBodySchema.parse({
        examiner_user_id: UUID,
        project_ids: [UUID2, UUID2],
      }),
    ).toThrow();
  });

  it("removal reason mandatory 10–500", () => {
    expect(() => removeExaminerBodySchema.parse({ reason: "short" })).toThrow();
    expect(
      removeExaminerBodySchema.parse({ reason: "  unavailable this session  " }),
    ).toEqual({ reason: "unavailable this session" });
  });
});
