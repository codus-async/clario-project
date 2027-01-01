import { ProjectMilestoneState } from "@clario/shared-contracts";

import type {
  Prisma,
  project_milestone_state_enum,
} from "../../generated/prisma/client.js";

type Tx = Prisma.TransactionClient;

/**
 * Per-project milestone state materialisation (F-29/F-31, Slice 5
 * Step 1). `project_milestone_states` rows are the authoritative
 * progress derivation (FR-098); they are created:
 *
 * - for every existing project in scope when a milestone is
 *   configured (milestone service),
 * - for every new project at allocation time (Slice 4 allocation
 *   service hook — projects allocated before milestones existed get
 *   their rows from the first bullet instead),
 * - as a backstop at topic approval, which also unlocks Milestone 1.
 *
 * Initial gating (FR-090/BR-10): Milestone 1 is
 * `IN_PROGRESS_NOT_SUBMITTED` only once the topic is APPROVED
 * (`approved_topic_title` locked), otherwise `LOCKED`; milestone k>1
 * is unlocked only when milestone k-1's state is `APPROVED`.
 * `effective_deadline_utc` starts at the programme deadline (FR-096);
 * approved extensions (Step 6) move it per project thereafter.
 *
 * All helpers run inside the caller's tenant transaction under the
 * per-institution lifecycle lock, so materialisation cannot race
 * milestone configuration or allocation.
 */

export interface MilestoneForState {
  id: string;
  sequence_number: number;
  programme_deadline_utc: Date;
}

export function deriveIsOverdue(input: {
  progressState: string;
  effectiveDeadlineUtc: Date;
  now: Date;
}): boolean {
  const submittable =
    input.progressState === ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED ||
    input.progressState === ProjectMilestoneState.REVISIONS_REQUESTED ||
    input.progressState === ProjectMilestoneState.REJECTED;
  return submittable && input.now.getTime() > input.effectiveDeadlineUtc.getTime();
}

function initialState(input: {
  sequenceNumber: number;
  topicApproved: boolean;
  previousState: string | null;
}): ProjectMilestoneState {
  if (input.sequenceNumber === 1) {
    return input.topicApproved
      ? ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED
      : ProjectMilestoneState.LOCKED;
  }
  return input.previousState === ProjectMilestoneState.APPROVED
    ? ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED
    : ProjectMilestoneState.LOCKED;
}

/**
 * Creates any missing state rows for one project across the scope's
 * configured milestones (ordered by sequence). Existing rows are
 * never touched. Returns how many rows were created.
 */
export async function materialiseProjectMilestoneStates(
  tx: Tx,
  input: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
    projectId: string;
    now?: Date;
  },
): Promise<number> {
  const now = input.now ?? new Date();
  const [project, milestones, existing] = await Promise.all([
    tx.projects.findFirst({
      where: {
        id: input.projectId,
        institution_id: input.institutionId,
        programme_id: input.programmeId,
        academic_session_id: input.academicSessionId,
      },
      select: { id: true, approved_topic_title: true },
    }),
    tx.programme_milestones.findMany({
      where: {
        institution_id: input.institutionId,
        programme_id: input.programmeId,
        academic_session_id: input.academicSessionId,
      },
      orderBy: { sequence_number: "asc" },
      select: {
        id: true,
        sequence_number: true,
        programme_deadline_utc: true,
      },
    }),
    tx.project_milestone_states.findMany({
      where: { institution_id: input.institutionId, project_id: input.projectId },
      select: { milestone_id: true, progress_state: true },
    }),
  ]);
  if (project === null || milestones.length === 0) {
    return 0;
  }
  const stateByMilestone = new Map(
    existing.map((row) => [row.milestone_id, row.progress_state as string]),
  );
  const topicApproved = project.approved_topic_title !== null;
  let created = 0;
  let previousState: string | null = null;
  for (const milestone of milestones) {
    const existingState = stateByMilestone.get(milestone.id);
    if (existingState !== undefined) {
      previousState = existingState;
      continue;
    }
    const progressState = initialState({
      sequenceNumber: milestone.sequence_number,
      topicApproved,
      previousState,
    });
    await tx.project_milestone_states.create({
      data: {
        institution_id: input.institutionId,
        project_id: input.projectId,
        milestone_id: milestone.id,
        sequence_number: milestone.sequence_number,
        progress_state:
          progressState as project_milestone_state_enum,
        effective_deadline_utc: milestone.programme_deadline_utc,
        is_overdue: deriveIsOverdue({
          progressState,
          effectiveDeadlineUtc: milestone.programme_deadline_utc,
          now,
        }),
        updated_at: now,
      },
    });
    previousState = progressState;
    created += 1;
  }
  return created;
}

/**
 * Creates state rows for one newly configured milestone across every
 * existing project in scope. Returns how many rows were created.
 */
export async function materialiseMilestoneStatesForScope(
  tx: Tx,
  input: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
    milestone: MilestoneForState;
    now?: Date;
  },
): Promise<number> {
  const now = input.now ?? new Date();
  const projects = await tx.projects.findMany({
    where: {
      institution_id: input.institutionId,
      programme_id: input.programmeId,
      academic_session_id: input.academicSessionId,
    },
    select: { id: true, approved_topic_title: true },
  });
  if (projects.length === 0) {
    return 0;
  }
  const projectIds = projects.map((project) => project.id);
  const [existing, previousStates] = await Promise.all([
    tx.project_milestone_states.findMany({
      where: {
        institution_id: input.institutionId,
        milestone_id: input.milestone.id,
        project_id: { in: projectIds },
      },
      select: { project_id: true },
    }),
    input.milestone.sequence_number > 1
      ? tx.project_milestone_states.findMany({
          where: {
            institution_id: input.institutionId,
            project_id: { in: projectIds },
            sequence_number: input.milestone.sequence_number - 1,
          },
          select: { project_id: true, progress_state: true },
        })
      : Promise.resolve([]),
  ]);
  const existingProjects = new Set(existing.map((row) => row.project_id));
  const previousByProject = new Map(
    previousStates.map((row) => [row.project_id, row.progress_state as string]),
  );
  let created = 0;
  for (const project of projects) {
    if (existingProjects.has(project.id)) {
      continue;
    }
    const progressState = initialState({
      sequenceNumber: input.milestone.sequence_number,
      topicApproved: project.approved_topic_title !== null,
      previousState: previousByProject.get(project.id) ?? null,
    });
    await tx.project_milestone_states.create({
      data: {
        institution_id: input.institutionId,
        project_id: project.id,
        milestone_id: input.milestone.id,
        sequence_number: input.milestone.sequence_number,
        progress_state: progressState as project_milestone_state_enum,
        effective_deadline_utc: input.milestone.programme_deadline_utc,
        is_overdue: deriveIsOverdue({
          progressState,
          effectiveDeadlineUtc: input.milestone.programme_deadline_utc,
          now,
        }),
        updated_at: now,
      },
    });
    created += 1;
  }
  return created;
}

/**
 * Topic approval unlocks Milestone 1 (FR-090/BR-10): materialise any
 * missing states first (backstop for projects allocated before
 * milestones were configured), then flip a LOCKED sequence-1 state to
 * IN_PROGRESS_NOT_SUBMITTED and re-evaluate overdue. Later milestones
 * stay LOCKED until their predecessor is APPROVED (Step 4).
 */
export async function unlockFirstMilestoneOnTopicApproval(
  tx: Tx,
  input: {
    institutionId: string;
    programmeId: string;
    academicSessionId: string;
    projectId: string;
    now?: Date;
  },
): Promise<void> {
  const now = input.now ?? new Date();
  await materialiseProjectMilestoneStates(tx, { ...input, now });
  const first = await tx.project_milestone_states.findFirst({
    where: {
      institution_id: input.institutionId,
      project_id: input.projectId,
      sequence_number: 1,
    },
    select: { id: true, progress_state: true, effective_deadline_utc: true },
  });
  if (first === null || first.progress_state !== ProjectMilestoneState.LOCKED) {
    return;
  }
  await tx.project_milestone_states.update({
    where: { id: first.id },
    data: {
      progress_state:
        ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED as project_milestone_state_enum,
      is_overdue: deriveIsOverdue({
        progressState: ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED,
        effectiveDeadlineUtc: first.effective_deadline_utc,
        now,
      }),
      updated_at: now,
    },
  });
}
