import type {
  AcademicEntityStatus,
  ProjectArrangement,
  ProjectLifecycleStatus,
  ProjectType,
  StudentCohortStatus,
  SupervisorEligibilityStatus,
  TopicProposalStatus,
  UserAccountStatus,
} from "@clario/shared-contracts";

/**
 * F-21/F-22/F-23 wire shapes (REST Module C): snake_case mirrors of the
 * shared allocation/group DTOs. The group roster carries member identity
 * (name, email, matriculation number, submitter badge — FR-076) and is
 * only ever serialised for the coordinator of scope, group members and
 * the assigned supervisor; IA/PA are denied by PEP classification (F-18)
 * and per-project authorization. Topic status and assigned-supervisor
 * name are derived dashboard fields (FR-073) — no topic content, feedback
 * or approved title ever serialises here (BR-25).
 */

export interface ProjectAllocationWire {
  project_id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  project_type: ProjectType;
  lifecycle_status: ProjectLifecycleStatus;
  student_registration_id: string;
  arrangement_type: ProjectArrangement;
  cohort_status: StudentCohortStatus;
}

export interface ProjectGroupMemberWire {
  student_registration_id: string;
  student_user_id: string;
  full_name: string;
  email: string;
  matriculation_number: string;
  student_account_status: UserAccountStatus;
  is_designated_submitter: boolean;
  member_status: AcademicEntityStatus;
  joined_at: string;
}

export interface ProjectGroupWire {
  id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  project_id: string;
  group_code: string;
  project_type: ProjectType;
  lifecycle_status: ProjectLifecycleStatus;
  member_count: number;
  designated_submitter_registration_id: string | null;
  topic_status: TopicProposalStatus | null;
  assigned_supervisor_name: string | null;
  /** FR-055 flag for F-27; null when unassigned. */
  assigned_supervisor_eligibility_status: SupervisorEligibilityStatus | null;
  members: ProjectGroupMemberWire[];
  created_at: string;
  updated_at: string;
}

export interface ProjectGroupListWire {
  items: ProjectGroupWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

/** Raw group + project rows the service loads before deriving the roster. */
export interface ProjectGroupRow {
  id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  project_id: string;
  group_code: string;
  created_at: Date;
  updated_at: Date;
}

export interface ProjectGroupDerived {
  projectType: ProjectType;
  lifecycleStatus: ProjectLifecycleStatus;
  topicStatus: TopicProposalStatus | null;
  assignedSupervisorName: string | null;
  assignedSupervisorEligibilityStatus: SupervisorEligibilityStatus | null;
  members: ProjectGroupMemberWire[];
}

export function serializeProjectGroup(
  row: ProjectGroupRow,
  derived: ProjectGroupDerived,
): ProjectGroupWire {
  const submitter = derived.members.find(
    (member) => member.is_designated_submitter,
  );
  return {
    id: row.id,
    institution_id: row.institution_id,
    programme_id: row.programme_id,
    academic_session_id: row.academic_session_id,
    project_id: row.project_id,
    group_code: row.group_code,
    project_type: derived.projectType,
    lifecycle_status: derived.lifecycleStatus,
    member_count: derived.members.length,
    designated_submitter_registration_id:
      submitter?.student_registration_id ?? null,
    topic_status: derived.topicStatus,
    assigned_supervisor_name: derived.assignedSupervisorName,
    assigned_supervisor_eligibility_status:
      derived.assignedSupervisorEligibilityStatus,
    members: derived.members,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
