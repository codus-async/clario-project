import {
  AcademicEntityStatus,
  AcademicSessionStatus,
  TenantStatus,
  type IANATimezone,
  type UUID,
} from "@clario/shared-contracts";

/**
 * F-09–F-12 wire serialisers (REST §4.1 Module B). Domain values are emitted
 * snake_case like the F-01/F-02/F-03 endpoints; the shared DTOs
 * (`FacultyDto` etc.) remain the camelCase domain contracts.
 */

export interface InstitutionProfileRow {
  id: string;
  name: string;
  code_slug: string;
  country: string;
  timezone_iana: string;
  primary_contact_name: string;
  primary_contact_email: string;
  primary_contact_phone: string | null;
  account_status: string;
  created_at: Date;
  updated_at: Date;
}

export interface InstitutionStructureCounts {
  faculty_count: number;
  department_count: number;
  programme_count: number;
  academic_session_count: number;
}

/** `GET /institution/profile` / `PATCH /institution/timezone` wire shape. */
export interface InstitutionProfileWire {
  id: UUID;
  name: string;
  code_slug: string;
  country: string;
  timezone_iana: IANATimezone;
  primary_contact_name: string;
  primary_contact_email: string;
  primary_contact_phone: string | null;
  account_status: TenantStatus;
  structure: InstitutionStructureCounts;
  created_at_utc: string;
  updated_at_utc: string;
}

export function serializeInstitutionProfile(
  row: InstitutionProfileRow,
  structure: InstitutionStructureCounts,
): InstitutionProfileWire {
  return {
    id: row.id,
    name: row.name,
    code_slug: row.code_slug,
    country: row.country,
    timezone_iana: row.timezone_iana as IANATimezone,
    primary_contact_name: row.primary_contact_name,
    primary_contact_email: row.primary_contact_email,
    primary_contact_phone: row.primary_contact_phone,
    account_status: row.account_status as TenantStatus,
    structure,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}

export interface FacultyRow {
  id: string;
  institution_id: string;
  name: string;
  code: string;
  description: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface FacultyWire {
  id: UUID;
  institution_id: UUID;
  name: string;
  code: string;
  description: string | null;
  status: AcademicEntityStatus;
  active_departments_count: number;
  created_at_utc: string;
  updated_at_utc: string;
}

export function serializeFaculty(
  row: FacultyRow,
  activeDepartmentsCount: number,
): FacultyWire {
  return {
    id: row.id,
    institution_id: row.institution_id,
    name: row.name,
    code: row.code,
    description: row.description,
    status: row.status as AcademicEntityStatus,
    active_departments_count: activeDepartmentsCount,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}

export interface DepartmentRow {
  id: string;
  institution_id: string;
  faculty_id: string;
  name: string;
  code: string;
  description: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface DepartmentWire {
  id: UUID;
  institution_id: UUID;
  faculty_id: UUID;
  faculty_name: string;
  name: string;
  code: string;
  description: string | null;
  status: AcademicEntityStatus;
  active_programmes_count: number;
  created_at_utc: string;
  updated_at_utc: string;
}

export function serializeDepartment(
  row: DepartmentRow,
  facultyName: string,
  activeProgrammesCount: number,
): DepartmentWire {
  return {
    id: row.id,
    institution_id: row.institution_id,
    faculty_id: row.faculty_id,
    faculty_name: facultyName,
    name: row.name,
    code: row.code,
    description: row.description,
    status: row.status as AcademicEntityStatus,
    active_programmes_count: activeProgrammesCount,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}

export interface ProgrammeRow {
  id: string;
  institution_id: string;
  faculty_id: string;
  department_id: string;
  name: string;
  code: string;
  degree_award_title: string | null;
  project_guidelines_markdown: string | null;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface ProgrammeWire {
  id: UUID;
  institution_id: UUID;
  faculty_id: UUID;
  faculty_name: string;
  department_id: UUID;
  department_name: string;
  name: string;
  code: string;
  degree_award_title: string | null;
  project_guidelines_markdown: string | null;
  status: AcademicEntityStatus;
  created_at_utc: string;
  updated_at_utc: string;
}

export function serializeProgramme(
  row: ProgrammeRow,
  names: { facultyName: string; departmentName: string },
): ProgrammeWire {
  return {
    id: row.id,
    institution_id: row.institution_id,
    faculty_id: row.faculty_id,
    faculty_name: names.facultyName,
    department_id: row.department_id,
    department_name: names.departmentName,
    name: row.name,
    code: row.code,
    degree_award_title: row.degree_award_title,
    project_guidelines_markdown: row.project_guidelines_markdown,
    status: row.status as AcademicEntityStatus,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}

export interface AcademicSessionRow {
  id: string;
  institution_id: string;
  session_label: string;
  start_date: Date;
  end_date: Date;
  status: string;
  closed_at: Date | null;
  closed_by_user_id: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface AcademicSessionWire {
  id: UUID;
  institution_id: UUID;
  session_label: string;
  /** Calendar date (YYYY-MM-DD), evaluated in `institution_timezone`. */
  start_date: string;
  end_date: string;
  status: AcademicSessionStatus;
  institution_timezone: IANATimezone;
  closed_at_utc: string | null;
  closed_by_user_id: UUID | null;
  created_at_utc: string;
  updated_at_utc: string;
}

/** `@db.Date` columns arrive as UTC-midnight Dates; emit the calendar date. */
function toIsoDate(value: Date): string {
  return value.toISOString().slice(0, 10);
}

export function serializeAcademicSession(
  row: AcademicSessionRow,
  institutionTimezone: string,
): AcademicSessionWire {
  return {
    id: row.id,
    institution_id: row.institution_id,
    session_label: row.session_label,
    start_date: toIsoDate(row.start_date),
    end_date: toIsoDate(row.end_date),
    status: row.status as AcademicSessionStatus,
    institution_timezone: institutionTimezone as IANATimezone,
    closed_at_utc: row.closed_at?.toISOString() ?? null,
    closed_by_user_id: row.closed_by_user_id,
    created_at_utc: row.created_at.toISOString(),
    updated_at_utc: row.updated_at.toISOString(),
  };
}
