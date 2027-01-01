import { describe, expect, it } from "vitest";

import {
  addGroupMemberBodySchema,
  allocateIndividualBodySchema,
  createGroupBodySchema,
  listGroupsQuerySchema,
  removeGroupMemberBodySchema,
  transferGroupMemberBodySchema,
  updateGroupSubmitterBodySchema,
} from "../../../modules/coordinator/schemas/allocation-groups.schemas.js";

const ID_A = "0192f2c4-7b3a-7c1e-9a2b-3c4d5e6f7a8b";
const ID_B = "0192f2c4-7b3a-7c1e-9a2b-3c4d5e6f7a8c";
const ID_C = "0192f2c4-7b3a-7c1e-9a2b-3c4d5e6f7a8d";

describe("allocation/group boundary schemas (F-21–F-23)", () => {
  it("accepts an individual allocation and rejects smuggled scope fields", () => {
    expect(
      allocateIndividualBodySchema.safeParse({
        student_registration_id: ID_A,
      }).success,
    ).toBe(true);
    expect(
      allocateIndividualBodySchema.safeParse({
        student_registration_id: ID_A,
        programme_id: ID_B,
      }).success,
    ).toBe(false);
    expect(
      allocateIndividualBodySchema.safeParse({
        student_registration_id: ID_A,
        academic_session_id: ID_B,
      }).success,
    ).toBe(false);
  });

  it("requires at least two members and exactly one member submitter (BR-07/BR-08)", () => {
    const valid = {
      group_code: "CSC-2027-GRP-01",
      member_student_registration_ids: [ID_A, ID_B],
      designated_submitter_registration_ids: [ID_A],
    };
    expect(createGroupBodySchema.safeParse(valid).success).toBe(true);
    // AC-F22-02: one student is not a group.
    expect(
      createGroupBodySchema.safeParse({
        ...valid,
        member_student_registration_ids: [ID_A],
      }).success,
    ).toBe(false);
    // No maximum (decision 6): a large group parses.
    const manyMembers = Array.from(
      { length: 30 },
      (_, index) =>
        `0192f2c4-7b3a-7c1e-9a2b-3c4d5e6f7a${index.toString(16).padStart(2, "0")}`,
    );
    expect(
      createGroupBodySchema.safeParse({
        ...valid,
        member_student_registration_ids: manyMembers,
        designated_submitter_registration_ids: [manyMembers[0]],
      }).success,
    ).toBe(true);
    // Exactly one submitter, and the submitter must be a member.
    expect(
      createGroupBodySchema.safeParse({
        ...valid,
        designated_submitter_registration_ids: [],
      }).success,
    ).toBe(false);
    expect(
      createGroupBodySchema.safeParse({
        ...valid,
        designated_submitter_registration_ids: [ID_A, ID_B],
      }).success,
    ).toBe(false);
    expect(
      createGroupBodySchema.safeParse({
        ...valid,
        designated_submitter_registration_ids: [ID_C],
      }).success,
    ).toBe(false);
    // Duplicate members rejected.
    expect(
      createGroupBodySchema.safeParse({
        ...valid,
        member_student_registration_ids: [ID_A, ID_A],
      }).success,
    ).toBe(false);
    // Scope smuggling rejected.
    expect(
      createGroupBodySchema.safeParse({ ...valid, institution_id: ID_C })
        .success,
    ).toBe(false);
  });

  it("rejects revoking the only submitter with no replacement (AC-F23-03)", () => {
    expect(
      updateGroupSubmitterBodySchema.safeParse({
        designated_submitter_registration_ids: [ID_B],
      }).success,
    ).toBe(true);
    expect(
      updateGroupSubmitterBodySchema.safeParse({
        designated_submitter_registration_ids: [],
      }).success,
    ).toBe(false);
    expect(
      updateGroupSubmitterBodySchema.safeParse({
        designated_submitter_registration_ids: [ID_A, ID_B],
      }).success,
    ).toBe(false);
  });

  it("requires a bounded justification for membership adjustment (FR-077)", () => {
    expect(
      addGroupMemberBodySchema.safeParse({
        student_registration_id: ID_A,
        justification: "Late cohort registration approved by HOD.",
      }).success,
    ).toBe(true);
    expect(
      addGroupMemberBodySchema.safeParse({
        student_registration_id: ID_A,
        justification: "short",
      }).success,
    ).toBe(false);
    expect(
      removeGroupMemberBodySchema.safeParse({ justification: "x".repeat(501) })
        .success,
    ).toBe(false);
    expect(
      transferGroupMemberBodySchema.safeParse({
        target_group_id: ID_B,
        justification: "Rebalancing group sizes before topic submission.",
        replacement_submitter_registration_id: ID_C,
      }).success,
    ).toBe(true);
    expect(
      transferGroupMemberBodySchema.safeParse({
        justification: "Rebalancing group sizes before topic submission.",
      }).success,
    ).toBe(false);
  });

  it("parses the group list query with pagination defaults", () => {
    const parsed = listGroupsQuerySchema.parse({});
    expect(parsed.limit).toBeGreaterThan(0);
    expect(listGroupsQuerySchema.safeParse({ limit: 0 }).success).toBe(false);
    expect(
      listGroupsQuerySchema.safeParse({ programme_id: ID_A }).success,
    ).toBe(false);
  });
});
