import { describe, expect, it } from "vitest";

import {
  listCoordinatorTopicProposalsQuerySchema,
  submitTopicProposalBodySchema,
  topicAlternativeResponseBodySchema,
  topicDecisionBodySchema,
} from "../../../modules/coordinator/schemas/topic-proposals.schemas.js";

const ID_A = "0192f2c4-7b3a-7c1e-9a2b-3c4d5e6f7a8b";
const ID_B = "0192f2c4-7b3a-7c1e-9a2b-3c4d5e6f7a8c";

const VALID_PROPOSAL = {
  proposed_title: "A sufficiently long topic title",
  problem_statement: "x".repeat(50),
  objectives: "y".repeat(20),
  methodology: "Iterative prototyping with user evaluation.",
};

describe("topic proposal boundary schemas (F-20)", () => {
  it("accepts a valid proposal and rejects smuggled scope fields", () => {
    expect(submitTopicProposalBodySchema.safeParse(VALID_PROPOSAL).success).toBe(
      true,
    );
    expect(
      submitTopicProposalBodySchema.safeParse({
        ...VALID_PROPOSAL,
        parent_proposal_id: ID_A,
        keywords: ["machine learning"],
      }).success,
    ).toBe(true);
    for (const smuggled of [
      { programme_id: ID_B },
      { academic_session_id: ID_B },
      { institution_id: ID_B },
      { project_id: ID_B },
      { status: "APPROVED" },
    ]) {
      expect(
        submitTopicProposalBodySchema.safeParse({
          ...VALID_PROPOSAL,
          ...smuggled,
        }).success,
      ).toBe(false);
    }
  });

  it("enforces FR-063 field lengths", () => {
    expect(
      submitTopicProposalBodySchema.safeParse({
        ...VALID_PROPOSAL,
        proposed_title: "short",
      }).success,
    ).toBe(false);
    expect(
      submitTopicProposalBodySchema.safeParse({
        ...VALID_PROPOSAL,
        problem_statement: "too short",
      }).success,
    ).toBe(false);
    expect(
      submitTopicProposalBodySchema.safeParse({
        ...VALID_PROPOSAL,
        objectives: "short",
      }).success,
    ).toBe(false);
    expect(
      submitTopicProposalBodySchema.safeParse({
        ...VALID_PROPOSAL,
        methodology: "   ",
      }).success,
    ).toBe(false);
    expect(
      submitTopicProposalBodySchema.safeParse({
        ...VALID_PROPOSAL,
        keywords: Array.from({ length: 21 }, () => "keyword"),
      }).success,
    ).toBe(false);
  });

  it("requires feedback on REJECT and alternative fields + feedback on SUGGEST_ALTERNATIVE (FR-066, AC-F20-03)", () => {
    expect(
      topicDecisionBodySchema.safeParse({ decision: "APPROVE" }).success,
    ).toBe(true);
    expect(
      topicDecisionBodySchema.safeParse({ decision: "REJECT" }).success,
    ).toBe(false);
    expect(
      topicDecisionBodySchema.safeParse({
        decision: "REJECT",
        supervisor_feedback: "x".repeat(20),
      }).success,
    ).toBe(true);
    expect(
      topicDecisionBodySchema.safeParse({
        decision: "REJECT",
        supervisor_feedback: "too short",
      }).success,
    ).toBe(false);
    const alternative = {
      decision: "SUGGEST_ALTERNATIVE",
      alternative_topic_title: "A sufficiently long alternative",
      alternative_topic_description: "Description",
      alternative_topic_rationale: "Rationale",
    };
    // Feedback mandatory: a declined alternative becomes REJECTED.
    expect(topicDecisionBodySchema.safeParse(alternative).success).toBe(false);
    expect(
      topicDecisionBodySchema.safeParse({
        ...alternative,
        supervisor_feedback: "x".repeat(20),
      }).success,
    ).toBe(true);
    expect(
      topicDecisionBodySchema.safeParse({
        decision: "SUGGEST_ALTERNATIVE",
        supervisor_feedback: "x".repeat(20),
      }).success,
    ).toBe(false);
  });

  it("requires revised proposal fields on alternative ACCEPT (OD-02)", () => {
    expect(
      topicAlternativeResponseBodySchema.safeParse({ response: "DECLINE" })
        .success,
    ).toBe(true);
    expect(
      topicAlternativeResponseBodySchema.safeParse({ response: "ACCEPT" })
        .success,
    ).toBe(false);
    expect(
      topicAlternativeResponseBodySchema.safeParse({
        response: "ACCEPT",
        problem_statement: VALID_PROPOSAL.problem_statement,
        objectives: VALID_PROPOSAL.objectives,
        methodology: VALID_PROPOSAL.methodology,
      }).success,
    ).toBe(true);
  });

  it("accepts the FR-069 monitoring vocabulary and rejects unknown statuses", () => {
    for (const status of [
      "NO_TOPIC_PROPOSED",
      "SUBMITTED_AWAITING_SUPERVISOR",
      "UNDER_SUPERVISOR_REVIEW",
      "REJECTED",
      "ALTERNATIVE_SUGGESTED",
      "APPROVED",
      "SUPERSEDED",
    ]) {
      expect(
        listCoordinatorTopicProposalsQuerySchema.safeParse({
          topic_status: status,
        }).success,
      ).toBe(true);
    }
    expect(
      listCoordinatorTopicProposalsQuerySchema.safeParse({
        topic_status: "PENDING",
      }).success,
    ).toBe(false);
    expect(
      listCoordinatorTopicProposalsQuerySchema.safeParse({
        programme_id: ID_A,
      }).success,
    ).toBe(false);
  });
});
