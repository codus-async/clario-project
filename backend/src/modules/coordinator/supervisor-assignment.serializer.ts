import type {
  ProjectLifecycleStatus,
  ProjectType,
  SupervisorEligibilityStatus,
  TopicProposalStatus,
} from "@clario/shared-contracts";

/**
 * F-24 wire shapes (REST Module C): snake_case mirrors of the shared
 * selector/assignment DTOs. The selector carries identity needed to
 * choose (name, title, department, tags) plus the F-25-lite workload
 * count — never email or institutional ID. Assignment results carry
 * IDs and statuses only; no topic content (BR-25).
 */

export interface CoordinatorSupervisorSelectorItemWire {
  supervisor_record_id: string;
  supervisor_user_id: string;
  full_name: string;
  academic_title: string;
  primary_department_id: string;
  primary_department_name: string;
  specialization_tags: string[];
  eligibility_status: SupervisorEligibilityStatus;
  active_assigned_projects_count: number;
}

export interface CoordinatorSupervisorSelectorListWire {
  items: CoordinatorSupervisorSelectorItemWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

export interface SupervisorAssignmentWire {
  project_id: string;
  project_type: ProjectType;
  supervisor_record_id: string;
  supervisor_user_id: string;
  supervisor_full_name: string;
  topic_proposal_id: string;
  topic_status: TopicProposalStatus;
  assigned_at: string;
  active_assigned_projects_count: number;
}

export interface AssignSupervisorResultWire {
  assignments: SupervisorAssignmentWire[];
  assigned_count: number;
}

/**
 * One completed F-27 reassignment (FR-084/FR-085): snake_case mirror of
 * the shared DTO. IDs, statuses and supervisor names only — never the
 * reassignment reason or topic content.
 */
export interface SupervisorReassignmentWire {
  project_id: string;
  project_type: ProjectType;
  lifecycle_status: ProjectLifecycleStatus;
  previous_supervisor_record_id: string;
  previous_supervisor_user_id: string;
  previous_supervisor_full_name: string;
  supervisor_record_id: string;
  supervisor_user_id: string;
  supervisor_full_name: string;
  topic_proposal_id: string | null;
  topic_status: TopicProposalStatus | null;
  reassigned_at: string;
  active_assigned_projects_count: number;
}
