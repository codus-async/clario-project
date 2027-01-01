import type {
  ProjectLifecycleStatus,
  ProjectType,
  SupervisorEligibilityStatus,
  TopicProposalStatus,
} from "@clario/shared-contracts";

/**
 * F-20 wire shapes (REST Modules C/D): snake_case mirrors of the shared
 * topic DTOs. Proposal content (title, abstract, objectives, methodology,
 * feedback, alternative suggestion) is confidential academic content —
 * serialised only for the owner, group members, the assigned supervisor
 * and the coordinator of scope, after per-project authorization
 * (FR-056/BR-25). The coordinator monitoring item carries derived status
 * only, never topic content.
 */

export interface TopicProposalRow {
  id: string;
  project_id: string;
  iteration_number: number;
  parent_proposal_id: string | null;
  proposed_title: string;
  problem_statement: string;
  objectives: string;
  methodology: string;
  keywords: string[];
  submitted_by_user_id: string;
  submitted_at: Date;
  status: string;
  reviewed_by_supervisor_id: string | null;
  reviewed_at: Date | null;
  supervisor_feedback: string | null;
  alternative_topic_title: string | null;
  alternative_topic_description: string | null;
  alternative_topic_rationale: string | null;
}

export interface TopicProposalWire {
  id: string;
  project_id: string;
  iteration_number: number;
  parent_proposal_id: string | null;
  proposed_title: string;
  problem_statement: string;
  objectives: string;
  methodology: string;
  keywords: string[];
  submitted_by_user_id: string;
  submitted_by_full_name: string;
  submitted_at: string;
  status: TopicProposalStatus;
  reviewed_by_supervisor_id: string | null;
  reviewed_at: string | null;
  supervisor_feedback: string | null;
  alternative_topic_title: string | null;
  alternative_topic_description: string | null;
  alternative_topic_rationale: string | null;
  duplicate_title_warning: boolean;
}

export interface TopicProposalListWire {
  items: TopicProposalWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

export function serializeTopicProposal(
  row: TopicProposalRow,
  derived: { submittedByFullName: string; duplicateTitleWarning: boolean },
): TopicProposalWire {
  return {
    id: row.id,
    project_id: row.project_id,
    iteration_number: row.iteration_number,
    parent_proposal_id: row.parent_proposal_id,
    proposed_title: row.proposed_title,
    problem_statement: row.problem_statement,
    objectives: row.objectives,
    methodology: row.methodology,
    keywords: row.keywords,
    submitted_by_user_id: row.submitted_by_user_id,
    submitted_by_full_name: derived.submittedByFullName,
    submitted_at: row.submitted_at.toISOString(),
    status: row.status as TopicProposalStatus,
    reviewed_by_supervisor_id: row.reviewed_by_supervisor_id,
    reviewed_at: row.reviewed_at?.toISOString() ?? null,
    supervisor_feedback: row.supervisor_feedback,
    alternative_topic_title: row.alternative_topic_title,
    alternative_topic_description: row.alternative_topic_description,
    alternative_topic_rationale: row.alternative_topic_rationale,
    duplicate_title_warning: derived.duplicateTitleWarning,
  };
}

/** One scope project in the coordinator monitoring list (FR-069). */
export interface CoordinatorTopicMonitoringItemWire {
  project_id: string;
  project_type: ProjectType;
  lifecycle_status: ProjectLifecycleStatus;
  group_id: string | null;
  group_code: string | null;
  student_count: number;
  designated_submitter_full_name: string | null;
  designated_submitter_matriculation_number: string | null;
  topic_status: TopicProposalStatus | null;
  latest_proposal_id: string | null;
  latest_iteration_number: number | null;
  latest_submitted_at: string | null;
  assigned_supervisor_name: string | null;
  /** FR-055 flag for F-27; null when unassigned. */
  assigned_supervisor_eligibility_status: SupervisorEligibilityStatus | null;
}

export interface CoordinatorTopicMonitoringListWire {
  items: CoordinatorTopicMonitoringItemWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}
