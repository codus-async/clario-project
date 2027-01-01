import type {
  ProjectArrangement,
  StudentCohortStatus,
  SupervisorEligibilityStatus,
  UserAccountStatus,
} from "@clario/shared-contracts";

/**
 * F-19 cohort roster wire shape (REST Module C, FR-062): snake_case mirror
 * of the shared `StudentCohortRegistrationDto`, plus the student's account
 * status (the F-19 roster table shows Registration Status
 * Active/Deactivated alongside participation status). Group code,
 * designated-submitter flag and assigned-supervisor name are derived by
 * the service from group membership / ACTIVE supervision history — they
 * stay null/false until allocation (Step 3) and supervisor assignment
 * (Step 5) populate them. No topic content ever serialises here; topic
 * status is a list filter only (BR-25).
 */
export interface CohortStudentRow {
  id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  student_user_id: string;
  matriculation_number: string;
  cohort_status: string;
  arrangement_type: string;
  project_id: string | null;
  group_id: string | null;
  registered_by_coordinator_id: string;
  created_at: Date;
  updated_at: Date;
}

export interface CohortStudentWire {
  id: string;
  institution_id: string;
  programme_id: string;
  academic_session_id: string;
  student_user_id: string;
  full_name: string;
  email: string;
  student_account_status: UserAccountStatus;
  matriculation_number: string;
  cohort_status: StudentCohortStatus;
  arrangement_type: ProjectArrangement;
  project_id: string | null;
  group_id: string | null;
  group_code: string | null;
  is_designated_submitter: boolean;
  assigned_supervisor_name: string | null;
  /** FR-055 flag for F-27; null when unassigned. */
  assigned_supervisor_eligibility_status: SupervisorEligibilityStatus | null;
  registered_by_coordinator_id: string;
  created_at: string;
  updated_at: string;
}

export interface CohortStudentListWire {
  items: CohortStudentWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

/** One per-row bulk cohort-import validation error (preview report). */
export interface BulkCohortImportRowErrorWire {
  row: number | null;
  field: string;
  code: string;
  message: string;
}

/**
 * `POST /coordinator/students/bulk-import` wire shape (F-19, Step 2): the
 * dry-run validation preview and the atomic import result share one report,
 * mirroring the F-13 bulk report plus the existing/new row classification.
 * `capacity.requested_users` counts only new users the batch would create.
 * The report never echoes submitted cell values (formula-injection safe).
 */
export interface BulkCohortImportReportWire {
  dry_run: boolean;
  valid: boolean;
  total_rows: number;
  valid_rows: number;
  error_rows: number;
  errors: BulkCohortImportRowErrorWire[];
  capacity: {
    counted_users: number;
    limit: number;
    requested_users: number;
  };
  existing_student_rows: number;
  new_student_rows: number;
  import_id: string | null;
  created_count: number;
  created_registration_ids: string[];
  created_user_ids: string[];
}

export interface CohortStudentDerived {
  fullName: string;
  email: string;
  studentAccountStatus: UserAccountStatus;
  groupCode: string | null;
  isDesignatedSubmitter: boolean;
  assignedSupervisorName: string | null;
  assignedSupervisorEligibilityStatus: SupervisorEligibilityStatus | null;
}

export function serializeCohortStudent(
  row: CohortStudentRow,
  derived: CohortStudentDerived,
): CohortStudentWire {
  return {
    id: row.id,
    institution_id: row.institution_id,
    programme_id: row.programme_id,
    academic_session_id: row.academic_session_id,
    student_user_id: row.student_user_id,
    full_name: derived.fullName,
    email: derived.email,
    student_account_status: derived.studentAccountStatus,
    matriculation_number: row.matriculation_number,
    cohort_status: row.cohort_status as StudentCohortStatus,
    arrangement_type: row.arrangement_type as ProjectArrangement,
    project_id: row.project_id,
    group_id: row.group_id,
    group_code: derived.groupCode,
    is_designated_submitter: derived.isDesignatedSubmitter,
    assigned_supervisor_name: derived.assignedSupervisorName,
    assigned_supervisor_eligibility_status:
      derived.assignedSupervisorEligibilityStatus,
    registered_by_coordinator_id: row.registered_by_coordinator_id,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
  };
}
