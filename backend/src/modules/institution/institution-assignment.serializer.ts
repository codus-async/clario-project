import type {
  AcademicEntityStatus,
  SupervisorEligibilityStatus,
  UUID,
} from "@clario/shared-contracts";

/**
 * F-15/F-16 wire serialisers (REST §4.1 Module B). Snake_case, matching the
 * F-09–F-14 responses; only administrative metadata is exposed.
 */

export interface CoordinatorAppointmentRow {
  id: string;
  institution_id: string;
  user_id: string;
  programme_id: string;
  academic_session_id: string;
  status: string;
  appointed_by_user_id: string;
  appointed_at: Date;
  revoked_at: Date | null;
  revocation_reason: string | null;
}

export interface CoordinatorAppointmentWire {
  id: UUID;
  institution_id: UUID;
  user_id: UUID;
  user_full_name: string;
  user_email: string;
  programme_id: UUID;
  programme_name: string;
  programme_code: string;
  academic_session_id: UUID;
  academic_session_label: string;
  status: AcademicEntityStatus;
  appointed_by_user_id: UUID;
  appointed_at_utc: string;
  revoked_at_utc: string | null;
  revocation_reason: string | null;
  /** True when this appointment newly granted PROJECT_COORDINATOR (FR-051). */
  coordinator_role_granted: boolean;
  mfa_required: boolean;
}

export interface CoordinatorAppointmentListWire {
  items: CoordinatorAppointmentWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

export function serializeCoordinatorAppointment(
  row: CoordinatorAppointmentRow,
  input: {
    userFullName: string;
    userEmail: string;
    programmeName: string;
    programmeCode: string;
    academicSessionLabel: string;
    coordinatorRoleGranted: boolean;
    mfaRequired: boolean;
  },
): CoordinatorAppointmentWire {
  return {
    id: row.id as UUID,
    institution_id: row.institution_id as UUID,
    user_id: row.user_id as UUID,
    user_full_name: input.userFullName,
    user_email: input.userEmail,
    programme_id: row.programme_id as UUID,
    programme_name: input.programmeName,
    programme_code: input.programmeCode,
    academic_session_id: row.academic_session_id as UUID,
    academic_session_label: input.academicSessionLabel,
    status: row.status as AcademicEntityStatus,
    appointed_by_user_id: row.appointed_by_user_id as UUID,
    appointed_at_utc: row.appointed_at.toISOString(),
    revoked_at_utc: row.revoked_at?.toISOString() ?? null,
    revocation_reason: row.revocation_reason,
    coordinator_role_granted: input.coordinatorRoleGranted,
    mfa_required: input.mfaRequired,
  };
}

export interface SupervisorRecordRow {
  id: string;
  institution_id: string;
  user_id: string;
  primary_department_id: string;
  academic_title: string;
  specialization_tags: string[];
  eligibility_status: string;
  created_at: Date;
  updated_at: Date;
}

export interface SupervisorRecordWire {
  id: UUID;
  institution_id: UUID;
  user_id: UUID;
  full_name: string;
  email: string;
  institutional_id_number: string;
  academic_title: string;
  primary_department_id: UUID;
  primary_department_name: string;
  specialization_tags: string[];
  eligibility_status: SupervisorEligibilityStatus;
  active_assigned_projects_count: number;
  /** True when this write newly granted PROJECT_SUPERVISOR (FR-054). */
  supervisor_role_granted: boolean;
  created_at_utc: string;
  updated_at_utc: string;
}

export interface SupervisorRecordListWire {
  items: SupervisorRecordWire[];
  next_cursor: string | null;
  has_more: boolean;
  limit: number;
}

export function serializeSupervisorRecord(
  row: SupervisorRecordRow,
  input: {
    fullName: string;
    email: string;
    institutionalIdNumber: string;
    primaryDepartmentName: string;
    activeAssignedProjectsCount: number;
    supervisorRoleGranted: boolean;
  },
): SupervisorRecordWire {
  return {
    id: row.id as UUID,
    institution_id: row.institution_id as UUID,
    user_id: row.user_id as UUID,
    full_name: input.fullName,
    email: input.email,
    institutional_id_number: input.institutionalIdNumber,
    academic_title: row.academic_title,
    primary_department_id: row.primary_department_id as UUID,
    primary_department_name: input.primaryDepartmentName,
    specialization_tags: [...row.specialization_tags],
    eligibility_status: row.eligibility_status as SupervisorEligibilityStatus,
    active_assigned_projects_count: input.activeAssignedProjectsCount,
    supervisor_role_granted: input.supervisorRoleGranted,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}
