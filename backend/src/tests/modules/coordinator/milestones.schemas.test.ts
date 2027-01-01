import { describe, expect, it } from "vitest";

import {
  createMilestoneBodySchema,
  reorderMilestonesBodySchema,
  updateMilestoneBodySchema,
  updateProgrammeGuidelinesBodySchema,
} from "../../../modules/coordinator/schemas/milestones.schemas.js";

const MILESTONE_A = "0192f3c4-7a1b-7c2d-8e3f-4a5b6c7d8e01";
const MILESTONE_B = "0192f3c4-7a1b-7c2d-8e3f-4a5b6c7d8e02";

describe("milestone boundary schemas (F-29/F-30)", () => {
  it("accepts a create body and defaults type to INTERIM", () => {
    const parsed = createMilestoneBodySchema.parse({
      title: "Chapter 1",
      description_and_requirements: "Introduction and background.",
      deadline_utc: "2026-12-01T23:59:00+01:00",
    });
    expect(parsed.milestone_type).toBe("INTERIM");
    expect(parsed.permitted_extensions).toBeUndefined();
  });

  it("rejects scope smuggling, bad extensions and naive deadlines", () => {
    const base = {
      title: "Chapter 1",
      description_and_requirements: "Introduction.",
      deadline_utc: "2026-12-01T23:59:00+01:00",
    };
    expect(() =>
      createMilestoneBodySchema.parse({ ...base, programme_id: MILESTONE_A }),
    ).toThrow();
    expect(() =>
      createMilestoneBodySchema.parse({
        ...base,
        permitted_extensions: ["pdf", "exe"],
      }),
    ).toThrow();
    expect(() =>
      createMilestoneBodySchema.parse({
        ...base,
        permitted_extensions: ["pdf", "pdf"],
      }),
    ).toThrow(/duplicates/);
    expect(() =>
      createMilestoneBodySchema.parse({
        ...base,
        permitted_extensions: [],
      }),
    ).toThrow();
    // No offset: deadline timezone would be ambiguous (FR-094).
    expect(() =>
      createMilestoneBodySchema.parse({
        ...base,
        deadline_utc: "2026-12-01T23:59:00",
      }),
    ).toThrow();
    expect(() =>
      createMilestoneBodySchema.parse({ ...base, title: "x".repeat(151) }),
    ).toThrow();
  });

  it("patch requires at least one field; reorder rejects duplicates", () => {
    expect(() => updateMilestoneBodySchema.parse({})).toThrow();
    expect(
      updateMilestoneBodySchema.parse({ title: "Chapter One" }).title,
    ).toBe("Chapter One");
    expect(() =>
      reorderMilestonesBodySchema.parse({
        milestone_ids: [MILESTONE_A, MILESTONE_A],
      }),
    ).toThrow(/duplicates/);
    expect(
      reorderMilestonesBodySchema.parse({
        milestone_ids: [MILESTONE_B, MILESTONE_A],
      }).milestone_ids,
    ).toHaveLength(2);
  });

  it("guidelines accept markdown or null and reject scope fields", () => {
    expect(
      updateProgrammeGuidelinesBodySchema.parse({
        project_guidelines_markdown: "# Guidelines",
      }).project_guidelines_markdown,
    ).toBe("# Guidelines");
    expect(
      updateProgrammeGuidelinesBodySchema.parse({
        project_guidelines_markdown: null,
      }).project_guidelines_markdown,
    ).toBeNull();
    expect(() =>
      updateProgrammeGuidelinesBodySchema.parse({
        project_guidelines_markdown: "x",
        academic_session_id: MILESTONE_A,
      }),
    ).toThrow();
  });
});
