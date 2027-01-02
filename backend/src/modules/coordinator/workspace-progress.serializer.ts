import {
  ExtensionRequestStatus,
  MILESTONE_DUE_SOON_THRESHOLD_HOURS,
  ProjectMilestoneState,
  ReviewDecision,
  TopicProposalStatus,
  type AcademicSessionStatus,
  type AllowedFileExtension,
  type DeadlineIndicator,
  type MilestoneType,
  type PendingAction,
  type ProjectLifecycleStatus,
  type ProjectType,
  type SupervisorEligibilityStatus,
  type TopicStatusOrNone,
  type UserAccountStatus,
} from "@clario/shared-contracts";

import { formatDeadlineDisplay } from "./milestone.serializer.js";
import type { DefenceScheduleWire } from "./defence-schedule.serializer.js";
import type { ProjectRelationship } from "./coordinator.types.js";

/**
 * F-28/F-31/F-36/F-38 wire shapes (Slice 5 Step 2): snake_case mirrors
 * of the shared workspace/progress DTOs. One workspace payload serves
 * owner, group members, assigned supervisor and coordinator-of-scope;
 * the coordinator variant is metadata-only (approved decision 6) —
 * approved/proposed topic titles, document filenames, submission notes
 * and shared-draft titles are null there, while states, counts,
 * timestamps, names and matriculation numbers remain. Defence schedule
 * is live (F-49; venue/instructions redacted for coordinator) and
 * published result is live for the owning student only (F-61);
 * another group member's individual scores never serialise (FR-121).
 */

export interface WorkspaceStudentWire {
  student_registration_id: string;
  student_user_id: string;
  full_name: string;
  /** Null on coordinator monitoring surfaces (metadata-only). */
  email: string | null;
  matriculation_number: string;
  student_account_status: UserAccountStatus;
  is_designated_submitter: boolean;
}

export interface WorkspaceSupervisorWire {
  supervisor_user_id: string;
  supervisor_record_id: string;
  full_name: string;
  academic_title: string | null;
  eligibility_status: SupervisorEligibilityStatus | null;
  assigned_at: string;
}

export interface LatestVersionWire {
  submission_version_id: string;
  version_number: number;
  submitted_by_user_id: string;
  submitted_by_name: string | null;
  server_receipt_at: string;
  is_late: boolean;
  late_duration_minutes: number;
  late_duration_days_ceil: number;
  review_decision: ReviewDecision;
  reviewed_by_supervisor_id: string | null;
  reviewed_at: string | null;
  /** Null for coordinator (metadata-only, decision 6). */
  file_name: string | null;
  download_path: string | null;
  submission_notes: string | null;
  revision_summary_note: string | null;
}

export interface SharedDraftSummaryWire {
  shared_document_count: number;
  latest_updated_at: string | null;
  /** Null for coordinator / individual projects / no drafts. */
  latest: {
    shared_document_id: string;
    document_title: string;
    current_revision_number: number;
    target_milestone_id: string | null;
    last_uploaded_by_user_id: string;
    last_uploaded_by_name: string | null;
    updated_at: string;
    file_name: string | null;
    download_path: string | null;
  } | null;
}

export interface MilestoneProgressWire {
  milestone_id: string;
  sequence_number: number;
  title: string;
  milestone_type: MilestoneType;
  /** Null on coordinator monitoring; present in workspace roadmap. */
  description_and_requirements: string | null;
  permitted_extensions: AllowedFileExtension[];
  programme_deadline_utc: string;
  effective_deadline_utc: string;
  institution_timezone: string;
  deadline_display: string;
  state: ProjectMilestoneState;
  deadline_indicator: DeadlineIndicator;
  is_overdue: boolean;
  is_due_soon: boolean;
  version_count: number;
  latest_version_number: number;
  latest_version: LatestVersionWire | null;
  approved_version_id: string | null;
  approved_at: string | null;
  /** F-38 clarity: shared drafts never count as formal submission. */
  formal_submission_status:
    | "NOT_YET_FORMALLY_SUBMITTED"
    | ProjectMilestoneState;
  shared_drafts: SharedDraftSummaryWire;
}

export interface ProgressSummaryWire {
  total_milestones: number;
  approved_milestones: number;
  completion_percentage: number;
  current_milestone_id: string | null;
  current_milestone_sequence: number | null;
  current_milestone_title: string | null;
  current_milestone_state: ProjectMilestoneState | null;
  overdue_count: number;
  pending_review_count: number;
  pending_extension_count: number;
}

export interface ProjectProgressSummaryWire {
  project_id: string;
  programme_id: string;
  programme_name: string;
  programme_code: string;
  academic_session_id: string;
  academic_session_label: string;
  academic_session_status: AcademicSessionStatus;
  project_type: ProjectType;
  group_id: string | null;
  group_code: string | null;
  lifecycle_status: ProjectLifecycleStatus;
  /** Null on coordinator monitoring (metadata-only, decision 6). */
  approved_topic_title: string | null;
  topic_status: TopicStatusOrNone;
  assigned_supervisor_user_id: string | null;
  assigned_supervisor_name: string | null;
  assigned_supervisor_eligibility_status: SupervisorEligibilityStatus | null;
  students: WorkspaceStudentWire[];
  progress: ProgressSummaryWire;
  milestones: MilestoneProgressWire[];
  pending_actions: PendingAction[];
  is_overdue: boolean;
  latest_activity_at: string | null;
  workspace_path: string;
}

export interface ProjectWorkspaceWire {
  project_id: string;
  institution_id: string;
  institution_timezone: string;
  programme_id: string;
  programme_name: string;
  programme_code: string;
  academic_session_id: string;
  academic_session_label: string;
  academic_session_status: AcademicSessionStatus;
  project_type: ProjectType;
  arrangement_type: "INDIVIDUAL" | "GROUP";
  lifecycle_status: ProjectLifecycleStatus;
  group_id: string | null;
  group_code: string | null;
  designated_submitter_registration_id: string | null;
  viewer: {
    relationship: ProjectRelationship;
    student_registration_id: string | null;
    is_designated_submitter: boolean;
    /** BR-08: owner or designated submitter may formally submit. */
    can_submit_formally: boolean;
    /** True when this payload was redacted to metadata-only. */
    metadata_only: boolean;
  };
  topic: {
    status: TopicStatusOrNone;
    /** Null for coordinator (metadata-only, decision 6). */
    approved_topic_title: string | null;
    proposed_title: string | null;
    latest_proposal_id: string | null;
    latest_iteration_number: number | null;
    submitted_at: string | null;
    reviewed_at: string | null;
  };
  assigned_supervisor: WorkspaceSupervisorWire | null;
  students: WorkspaceStudentWire[];
  project_guidelines_markdown: string | null;
  progress: ProgressSummaryWire;
  milestones: MilestoneProgressWire[];
  /** Group submission ledger (FR-127/FR-128); same rows as roadmap. */
  submission_ledger: MilestoneProgressWire[];
  pending_actions: PendingAction[];
  /**
   * Live defence schedule (F-49, FR-168) or null when unscheduled.
   * Coordinator variant redacts venue/instructions (metadata-only).
   */
  defence_schedule: DefenceScheduleWire | null;
  /**
   * Own published result summary (F-61, Slice 6 Step 7): non-null
   * only for the owning student after publication. Coordinator
   * (metadata-only), supervisor and other group members always
   * null — FR-121 privacy by absence.
   */
  published_result: {
    final_rounded_score: string;
    letter_grade: string;
    academic_outcome: "PASS" | "FAIL";
    published_at: string;
    result_breakdown_path: string;
    completion_status_path: string;
  } | null;
  latest_activity_at: string | null;
}

export interface SupervisorDashboardWire {
  items: ProjectProgressSummaryWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
  total_assigned_projects: number;
  pending_review_projects: number;
  overdue_projects: number;
}

export interface CoordinatorMilestoneAggregateWire {
  milestone_id: string;
  sequence_number: number;
  title: string;
  milestone_type: MilestoneType;
  total_projects: number;
  state_counts: Record<ProjectMilestoneState, number>;
  overdue_count: number;
  approved_percentage: number;
}

export interface CoordinatorProgressMonitoringWire {
  programme_id: string;
  programme_name: string;
  programme_code: string;
  academic_session_id: string;
  academic_session_label: string;
  academic_session_status: AcademicSessionStatus;
  institution_timezone: string;
  aggregates: {
    total_projects: number;
    individual_projects: number;
    group_projects: number;
    projects_with_supervisor: number;
    projects_without_supervisor: number;
    overdue_projects: number;
    pending_review_projects: number;
    pending_extension_projects: number;
    topic_status_counts: Record<TopicStatusOrNone, number>;
    lifecycle_status_counts: Partial<Record<ProjectLifecycleStatus, number>>;
    milestones: CoordinatorMilestoneAggregateWire[];
  };
  items: ProjectProgressSummaryWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
  filtered_total: number;
}

/** Submittable states for overdue/due-soon derivation (FR-098/FR-099). */
export function isSubmittableState(state: string): boolean {
  return (
    state === ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED ||
    state === ProjectMilestoneState.REVISIONS_REQUESTED ||
    state === ProjectMilestoneState.REJECTED
  );
}

export function deriveDeadlineIndicator(input: {
  state: ProjectMilestoneState;
  effectiveDeadlineUtc: Date;
  now: Date;
  latestVersionIsLate: boolean | null;
}): { indicator: DeadlineIndicator; isOverdue: boolean; isDueSoon: boolean } {
  const { state, effectiveDeadlineUtc, now } = input;
  if (state === ProjectMilestoneState.APPROVED) {
    return { indicator: "APPROVED", isOverdue: false, isDueSoon: false };
  }
  if (state === ProjectMilestoneState.LOCKED) {
    return { indicator: "LOCKED", isOverdue: false, isDueSoon: false };
  }
  if (state === ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW) {
    return {
      indicator: input.latestVersionIsLate ? "SUBMITTED_LATE" : "SUBMITTED_ON_TIME",
      isOverdue: false,
      isDueSoon: false,
    };
  }
  const msUntilDeadline = effectiveDeadlineUtc.getTime() - now.getTime();
  if (msUntilDeadline < 0) {
    return { indicator: "OVERDUE", isOverdue: true, isDueSoon: false };
  }
  const dueSoon =
    msUntilDeadline <= MILESTONE_DUE_SOON_THRESHOLD_HOURS * 60 * 60 * 1000;
  return {
    indicator: dueSoon ? "DUE_SOON" : "ON_TRACK",
    isOverdue: false,
    isDueSoon: dueSoon,
  };
}

export function emptyStateCounts(): Record<ProjectMilestoneState, number> {
  return {
    [ProjectMilestoneState.LOCKED]: 0,
    [ProjectMilestoneState.IN_PROGRESS_NOT_SUBMITTED]: 0,
    [ProjectMilestoneState.SUBMITTED_AWAITING_REVIEW]: 0,
    [ProjectMilestoneState.REVISIONS_REQUESTED]: 0,
    [ProjectMilestoneState.REJECTED]: 0,
    [ProjectMilestoneState.APPROVED]: 0,
  };
}

export function emptyTopicStatusCounts(): Record<TopicStatusOrNone, number> {
  return {
    NO_TOPIC_PROPOSED: 0,
    [TopicProposalStatus.SUBMITTED_AWAITING_SUPERVISOR]: 0,
    [TopicProposalStatus.UNDER_SUPERVISOR_REVIEW]: 0,
    [TopicProposalStatus.APPROVED]: 0,
    [TopicProposalStatus.REJECTED]: 0,
    [TopicProposalStatus.ALTERNATIVE_SUGGESTED]: 0,
    [TopicProposalStatus.SUPERSEDED]: 0,
  };
}

export function isOpenExtensionStatus(status: string): boolean {
  return (
    status === ExtensionRequestStatus.PENDING_SUPERVISOR_RECOMMENDATION ||
    status === ExtensionRequestStatus.RECOMMENDED_PENDING_COORDINATOR
  );
}

export { formatDeadlineDisplay };
