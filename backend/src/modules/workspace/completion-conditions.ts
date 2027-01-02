import type { CompletionConditionsDto } from "@clario/shared-contracts";

import type { Prisma } from "../../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * F-62 five-condition evaluation (FR-216–FR-218, decision 19),
 * Slice 6 Step 7. Shared by publication (materialises the
 * `cond_*` columns + lifecycle) and the student completion /
 * breakdown reads (live derivation, so flags never go stale).
 *
 * Conditions are literal: (1) topic approved, (2) every interim
 * milestone approved (vacuously true when the programme configured
 * none), (3) final-submission milestone approved, (4) assessments
 * completed (caller-supplied: consolidation completeness for the
 * student/project), (5) result published AND passed.
 *
 * Terminal completion (decision 19) is conditions 1–4 plus
 * publication regardless of outcome: a FAIL student completes with
 * the FAIL outcome recorded and condition 5 honestly false,
 * rather than staying published awaiting P1 carry-forward (F-63).
 */
export interface CompletionEvaluation {
  conditions: CompletionConditionsDto;
  allConditionsMet: boolean;
  /** Conditions 1–4 + published (PASS or FAIL, decision 19). */
  isTerminallyCompleted: boolean;
}

export async function evaluateCompletionConditions(
  tx: Tx,
  input: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
    projectId: string;
    approvedTopicTitle: string | null;
    assessmentsCompleted: boolean;
    resultPublished: boolean;
    academicOutcome: string | null;
  },
): Promise<CompletionEvaluation> {
  const [approvedTopic, milestones, states] = await Promise.all([
    input.approvedTopicTitle !== null
      ? Promise.resolve({ id: "approved-title" })
      : tx.topic_proposals.findFirst({
          where: {
            institution_id: input.institutionId,
            project_id: input.projectId,
            status: "APPROVED",
          },
          select: { id: true },
        }),
    tx.programme_milestones.findMany({
      where: {
        institution_id: input.institutionId,
        programme_id: input.programmeId,
        academic_session_id: input.academicSessionId,
      },
      select: { id: true, milestone_type: true },
    }),
    tx.project_milestone_states.findMany({
      where: {
        institution_id: input.institutionId,
        project_id: input.projectId,
      },
      select: { milestone_id: true, progress_state: true },
    }),
  ]);
  const stateByMilestone = new Map(
    states.map((s) => [s.milestone_id, s.progress_state]),
  );
  const interim = milestones.filter(
    (m) => m.milestone_type === "INTERIM",
  );
  const final = milestones.filter(
    (m) => m.milestone_type === "FINAL_SUBMISSION",
  );
  const conditions: CompletionConditionsDto = {
    topic_approved: approvedTopic !== null,
    interim_milestones_approved: interim.every(
      (m) => stateByMilestone.get(m.id) === "APPROVED",
    ),
    final_submission_approved:
      final.length > 0 &&
      final.every((m) => stateByMilestone.get(m.id) === "APPROVED"),
    assessments_completed: input.assessmentsCompleted,
    result_published_and_passed:
      input.resultPublished && input.academicOutcome === "PASS",
  };
  const firstFour =
    conditions.topic_approved &&
    conditions.interim_milestones_approved &&
    conditions.final_submission_approved &&
    conditions.assessments_completed;
  return {
    conditions,
    allConditionsMet: firstFour && conditions.result_published_and_passed,
    isTerminallyCompleted: firstFour && input.resultPublished,
  };
}
