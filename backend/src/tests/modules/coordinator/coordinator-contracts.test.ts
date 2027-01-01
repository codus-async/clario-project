import {
  ProjectArrangement,
  ProjectType,
  StudentCohortStatus,
  SupervisionAssignmentStatus,
  assignSupervisorRequestDtoSchema,
  createProjectGroupRequestDtoSchema,
  projectArrangementSchema,
  projectTypeSchema,
  reassignSupervisorRequestDtoSchema,
  studentCohortRegistrationDtoSchema,
  studentCohortStatusSchema,
  submitTopicProposalRequestDtoSchema,
  supervisorReassignmentDtoSchema,
  supervisionAssignmentStatusSchema,
  supervisorTopicDecisionRequestDtoSchema,
  topicAlternativeResponseRequestDtoSchema,
  updateGroupSubmitterAuthorityRequestDtoSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  INSTITUTION_USER_CEILING,
  institutionCapacityExceeded,
} from "../../../modules/institution/institution-capacity.js";

const ID_A = "11111111-1111-4111-8111-111111111111";
const ID_B = "22222222-2222-4222-8222-222222222222";
const ID_C = "33333333-3333-4333-8333-333333333333";

/**
 * Slice 4 shared contracts registered in Step 0: enum parity with the
 * reference contracts and the approved-default deviations (exactly one
 * designated submitter, decision 6; topic field lengths; bulk assignment
 * duplicate rejection, decision 11; reassignment reason, decision 12).
 */
describe("Slice 4 shared enum schemas", () => {
  it("accepts every reference enum value and rejects unknown ones", () => {
    for (const value of Object.values(StudentCohortStatus)) {
      expect(studentCohortStatusSchema.parse(value)).toBe(value);
    }
    for (const value of Object.values(ProjectArrangement)) {
      expect(projectArrangementSchema.parse(value)).toBe(value);
    }
    for (const value of Object.values(ProjectType)) {
      expect(projectTypeSchema.parse(value)).toBe(value);
    }
    for (const value of Object.values(SupervisionAssignmentStatus)) {
      expect(supervisionAssignmentStatusSchema.parse(value)).toBe(value);
    }
    expect(studentCohortStatusSchema.safeParse("WITHDRAWN").success).toBe(
      false,
    );
    expect(projectArrangementSchema.safeParse("PAIR").success).toBe(false);
  });
});

describe("Slice 4 shared DTO schemas", () => {
  it("parses a cohort registration DTO", () => {
    const dto = studentCohortRegistrationDtoSchema.parse({
      id: ID_A,
      institutionId: ID_B,
      programmeId: ID_C,
      academicSessionId: ID_A,
      studentUserId: ID_B,
      fullName: "Ada Lovelace",
      email: "ada@example.edu",
      matriculationNumber: "CSC/2026/001",
      cohortStatus: StudentCohortStatus.REGISTERED_AWAITING_TOPIC,
      arrangementType: ProjectArrangement.UNASSIGNED,
      projectId: null,
      groupId: null,
      groupCode: null,
      isDesignatedSubmitter: false,
      assignedSupervisorName: null,
      assignedSupervisorEligibilityStatus: null,
    });
    expect(dto.cohortStatus).toBe("REGISTERED_AWAITING_TOPIC");
  });

  it("enforces topic proposal field lengths (FR-063)", () => {
    const valid = {
      proposedTitle: "A sufficiently long topic title",
      problemStatement: "x".repeat(50),
      objectives: "y".repeat(20),
      methodology: "Iterative prototyping with user evaluation.",
    };
    expect(submitTopicProposalRequestDtoSchema.parse(valid)).toMatchObject({
      proposedTitle: valid.proposedTitle,
    });
    expect(
      submitTopicProposalRequestDtoSchema.safeParse({
        ...valid,
        proposedTitle: "short",
      }).success,
    ).toBe(false);
    expect(
      submitTopicProposalRequestDtoSchema.safeParse({
        ...valid,
        problemStatement: "too short",
      }).success,
    ).toBe(false);
    expect(
      submitTopicProposalRequestDtoSchema.safeParse({
        ...valid,
        methodology: "   ",
      }).success,
    ).toBe(false);
  });

  it("requires feedback on REJECT and alternative fields on SUGGEST_ALTERNATIVE (FR-066)", () => {
    expect(
      supervisorTopicDecisionRequestDtoSchema.safeParse({
        decision: "APPROVE",
      }).success,
    ).toBe(true);
    expect(
      supervisorTopicDecisionRequestDtoSchema.safeParse({
        decision: "REJECT",
      }).success,
    ).toBe(false);
    expect(
      supervisorTopicDecisionRequestDtoSchema.safeParse({
        decision: "REJECT",
        supervisorFeedback: "x".repeat(20),
      }).success,
    ).toBe(true);
    expect(
      supervisorTopicDecisionRequestDtoSchema.safeParse({
        decision: "SUGGEST_ALTERNATIVE",
        alternativeTopicTitle: "A sufficiently long alternative",
      }).success,
    ).toBe(false);
    expect(
      supervisorTopicDecisionRequestDtoSchema.safeParse({
        decision: "SUGGEST_ALTERNATIVE",
        alternativeTopicTitle: "A sufficiently long alternative",
        alternativeTopicDescription: "Description",
        alternativeTopicRationale: "Rationale",
      }).success,
      // Feedback is mandatory too: a declined alternative becomes REJECTED.
    ).toBe(false);
    expect(
      supervisorTopicDecisionRequestDtoSchema.safeParse({
        decision: "SUGGEST_ALTERNATIVE",
        supervisorFeedback: "x".repeat(20),
        alternativeTopicTitle: "A sufficiently long alternative",
        alternativeTopicDescription: "Description",
        alternativeTopicRationale: "Rationale",
      }).success,
    ).toBe(true);
    // OD-02: ACCEPT carries the revised proposal for final sign-off.
    expect(
      topicAlternativeResponseRequestDtoSchema.safeParse({
        response: "ACCEPT",
      }).success,
    ).toBe(false);
    expect(
      topicAlternativeResponseRequestDtoSchema.safeParse({
        response: "ACCEPT",
        problemStatement: "x".repeat(50),
        objectives: "y".repeat(20),
        methodology: "Iterative prototyping.",
      }).success,
    ).toBe(true);
    expect(
      topicAlternativeResponseRequestDtoSchema.parse({ response: "DECLINE" }),
    ).toEqual({ response: "DECLINE" });
  });

  it("requires at least two members and exactly one submitter who is a member (decision 6)", () => {
    expect(
      createProjectGroupRequestDtoSchema.safeParse({
        groupCode: "CSC-GRP-01",
        memberStudentRegistrationIds: [ID_A, ID_B],
        designatedSubmitterRegistrationIds: [ID_A],
      }).success,
    ).toBe(true);
    expect(
      createProjectGroupRequestDtoSchema.safeParse({
        groupCode: "CSC-GRP-01",
        memberStudentRegistrationIds: [ID_A],
        designatedSubmitterRegistrationIds: [ID_A],
      }).success,
    ).toBe(false);
    expect(
      createProjectGroupRequestDtoSchema.safeParse({
        groupCode: "CSC-GRP-01",
        memberStudentRegistrationIds: [ID_A, ID_B, ID_C],
        designatedSubmitterRegistrationIds: [ID_A, ID_B],
      }).success,
    ).toBe(false);
    expect(
      createProjectGroupRequestDtoSchema.safeParse({
        groupCode: "CSC-GRP-01",
        memberStudentRegistrationIds: [ID_A, ID_B],
        designatedSubmitterRegistrationIds: [ID_C],
      }).success,
    ).toBe(false);
    expect(
      createProjectGroupRequestDtoSchema.safeParse({
        groupCode: "CSC-GRP-01",
        memberStudentRegistrationIds: [ID_A, ID_A],
        designatedSubmitterRegistrationIds: [ID_A],
      }).success,
    ).toBe(false);
    expect(
      updateGroupSubmitterAuthorityRequestDtoSchema.safeParse({
        designatedSubmitterRegistrationIds: [],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate project ids in bulk assignment (decision 11)", () => {
    expect(
      assignSupervisorRequestDtoSchema.safeParse({
        projectIds: [ID_A, ID_B],
        supervisorRecordId: ID_C,
      }).success,
    ).toBe(true);
    expect(
      assignSupervisorRequestDtoSchema.safeParse({
        projectIds: [ID_A, ID_A],
        supervisorRecordId: ID_C,
      }).success,
    ).toBe(false);
    expect(
      assignSupervisorRequestDtoSchema.safeParse({
        projectIds: [],
        supervisorRecordId: ID_C,
      }).success,
    ).toBe(false);
  });

  it("enforces the reassignment reason length (decision 12)", () => {
    expect(
      reassignSupervisorRequestDtoSchema.safeParse({
        newSupervisorRecordId: ID_A,
        reassignmentReason: "Supervisor on sabbatical leave",
      }).success,
    ).toBe(true);
    expect(
      reassignSupervisorRequestDtoSchema.safeParse({
        newSupervisorRecordId: ID_A,
        reassignmentReason: "short",
      }).success,
    ).toBe(false);
  });

  it("reassignment result DTO carries IDs/status only (FR-085)", () => {
    const parsed = supervisorReassignmentDtoSchema.parse({
      projectId: ID_A,
      projectType: "INDIVIDUAL",
      lifecycleStatus: "ACTIVE_SUPERVISION",
      previousSupervisorRecordId: ID_B,
      previousSupervisorUserId: ID_C,
      previousSupervisorFullName: "Dr Alpha",
      supervisorRecordId: ID_C,
      supervisorUserId: ID_B,
      supervisorFullName: "Dr Beta",
      topicProposalId: ID_A,
      topicStatus: "APPROVED",
      reassignedAtUtc: "2027-01-01T00:00:00.000Z",
      activeAssignedProjectsCount: 1,
    });
    expect(parsed.topicStatus).toBe("APPROVED");
    expect(
      supervisorReassignmentDtoSchema.safeParse({
        ...parsed,
        topicStatus: "NOPE",
      }).success,
    ).toBe(false);
  });
});

describe("institution capacity gate arithmetic (FR-039)", () => {
  it("allows up to the limit and blocks beyond it", () => {
    expect(INSTITUTION_USER_CEILING).toBe(5000);
    expect(
      institutionCapacityExceeded({ countedUsers: 99, limit: 100 }, 1),
    ).toBe(false);
    expect(
      institutionCapacityExceeded({ countedUsers: 100, limit: 100 }, 1),
    ).toBe(true);
    expect(
      institutionCapacityExceeded({ countedUsers: 0, limit: 5000 }, 5000),
    ).toBe(false);
    expect(
      institutionCapacityExceeded({ countedUsers: 0, limit: 5000 }, 5001),
    ).toBe(true);
    // Existing-student cohort registration consumes no capacity (Step 1).
    expect(
      institutionCapacityExceeded({ countedUsers: 100, limit: 100 }, 0),
    ).toBe(false);
  });
});
