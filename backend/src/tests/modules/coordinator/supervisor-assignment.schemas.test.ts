import { describe, expect, it } from "vitest";

import {
  assignSupervisorBodySchema,
  listCoordinatorSupervisorsQuerySchema,
  reassignSupervisorBodySchema,
} from "../../../modules/coordinator/schemas/supervisor-assignment.schemas.js";

const PROJECT_A = "0192f3c4-7a1b-7c2d-8e3f-4a5b6c7d8e01";
const PROJECT_B = "0192f3c4-7a1b-7c2d-8e3f-4a5b6c7d8e02";
const RECORD = "0192f3c4-7a1b-7c2d-8e3f-4a5b6c7d8e03";

describe("supervisor assignment boundary schemas (F-24)", () => {
  it("accepts single and bulk assignment bodies", () => {
    expect(
      assignSupervisorBodySchema.parse({
        project_ids: [PROJECT_A],
        supervisor_record_id: RECORD,
      }),
    ).toEqual({ project_ids: [PROJECT_A], supervisor_record_id: RECORD });
    expect(
      assignSupervisorBodySchema.parse({
        project_ids: [PROJECT_A, PROJECT_B],
        supervisor_record_id: RECORD,
      }).project_ids,
    ).toHaveLength(2);
  });

  it("rejects duplicates, empty batches and scope smuggling", () => {
    expect(() =>
      assignSupervisorBodySchema.parse({
        project_ids: [PROJECT_A, PROJECT_A],
        supervisor_record_id: RECORD,
      }),
    ).toThrow(/duplicates/);
    expect(() =>
      assignSupervisorBodySchema.parse({
        project_ids: [],
        supervisor_record_id: RECORD,
      }),
    ).toThrow();
    expect(() =>
      assignSupervisorBodySchema.parse({
        project_ids: [PROJECT_A],
        supervisor_record_id: RECORD,
        programme_id: PROJECT_B,
      }),
    ).toThrow();
    expect(() =>
      assignSupervisorBodySchema.parse({
        project_ids: [PROJECT_A],
        supervisor_record_id: RECORD,
        institution_id: PROJECT_B,
      }),
    ).toThrow();
  });

  it("selector query defaults limit and rejects unknown fields", () => {
    const parsed = listCoordinatorSupervisorsQuerySchema.parse({});
    expect(parsed.limit).toBeGreaterThan(0);
    expect(
      listCoordinatorSupervisorsQuerySchema.parse({
        search: "Okonkwo",
        primary_department_id: RECORD,
        limit: "5",
      }),
    ).toMatchObject({ search: "Okonkwo", limit: 5 });
    expect(() =>
      listCoordinatorSupervisorsQuerySchema.parse({
        eligibility_status: "UNAVAILABLE_ON_LEAVE",
      }),
    ).toThrow();
  });

  it("reassignment body: reason 10-500 mandatory, scope smuggling rejected (FR-084)", () => {
    expect(
      reassignSupervisorBodySchema.parse({
        supervisor_record_id: RECORD,
        reason: "Supervisor A on sabbatical leave",
      }),
    ).toEqual({
      supervisor_record_id: RECORD,
      reason: "Supervisor A on sabbatical leave",
    });
    // Trimmed length bounds: 9 and 501 chars fail, 10 and 500 pass.
    for (const reason of ["x".repeat(9), "x".repeat(501), "  short  ", ""]) {
      expect(() =>
        reassignSupervisorBodySchema.parse({
          supervisor_record_id: RECORD,
          reason,
        }),
      ).toThrow();
    }
    for (const reason of ["x".repeat(10), "x".repeat(500)]) {
      expect(
        reassignSupervisorBodySchema.parse({
          supervisor_record_id: RECORD,
          reason,
        }).reason,
      ).toBe(reason);
    }
    // Missing reason / record, and every scope-smuggling field.
    expect(() =>
      reassignSupervisorBodySchema.parse({ supervisor_record_id: RECORD }),
    ).toThrow();
    expect(() =>
      reassignSupervisorBodySchema.parse({
        reason: "Supervisor A on sabbatical leave",
      }),
    ).toThrow();
    for (const extra of [
      { institution_id: PROJECT_A },
      { programme_id: PROJECT_A },
      { academic_session_id: PROJECT_A },
      { project_id: PROJECT_A },
      { new_supervisor_record_id: RECORD },
    ]) {
      expect(() =>
        reassignSupervisorBodySchema.parse({
          supervisor_record_id: RECORD,
          reason: "Supervisor A on sabbatical leave",
          ...extra,
        }),
      ).toThrow();
    }
  });
});
