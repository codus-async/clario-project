import type { RoleCode } from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type {
  AcademicSessionWire,
  DepartmentWire,
  FacultyWire,
  InstitutionProfileWire,
  ProgrammeWire,
} from "./institution.serializer.js";
import type {
  ChangeAcademicSessionStatusBody,
  CreateAcademicSessionBody,
  CreateDepartmentBody,
  CreateFacultyBody,
  CreateProgrammeBody,
  ListAcademicSessionsQuery,
  ListDepartmentsQuery,
  ListFacultiesQuery,
  ListProgrammesQuery,
  UpdateDepartmentBody,
  UpdateFacultyBody,
  UpdateProgrammeBody,
  UpdateTimezoneBody,
} from "./schemas/institution-structure.schemas.js";

/** The authenticated Institutional Admin an operation is attributed to. */
export interface InstitutionActor {
  userId: string;
  activeRole: RoleCode;
  /** Source IP as seen by the API, or `null` when unavailable (audit column). */
  ip: string | null;
}

/**
 * Every command carries the session's tenant explicitly: `institutionId`
 * comes from the authenticated session (never path/body, BR-01) and
 * `tenantContext` is the PEP-built context bound to the DB transaction.
 */
interface TenantCommand {
  institutionId: string;
  tenantContext: TenantContext;
}

interface TenantMutation extends TenantCommand {
  actor: InstitutionActor;
}

export type GetProfileCommand = TenantCommand;
export type GetProfileResult = InstitutionProfileWire;

export interface UpdateTimezoneCommand extends TenantMutation {
  body: UpdateTimezoneBody;
}
export type UpdateTimezoneResult = InstitutionProfileWire;

export interface ListFacultiesCommand extends TenantCommand {
  query: ListFacultiesQuery;
}
export type ListFacultiesResult = FacultyWire[];

export interface CreateFacultyCommand extends TenantMutation {
  body: CreateFacultyBody;
}
export type CreateFacultyResult = FacultyWire;

export interface UpdateFacultyCommand extends TenantMutation {
  facultyId: string;
  body: UpdateFacultyBody;
}
export type UpdateFacultyResult = FacultyWire;

export interface ListDepartmentsCommand extends TenantCommand {
  query: ListDepartmentsQuery;
}
export type ListDepartmentsResult = DepartmentWire[];

export interface CreateDepartmentCommand extends TenantMutation {
  body: CreateDepartmentBody;
}
export type CreateDepartmentResult = DepartmentWire;

export interface UpdateDepartmentCommand extends TenantMutation {
  departmentId: string;
  body: UpdateDepartmentBody;
}
export type UpdateDepartmentResult = DepartmentWire;

export interface ListProgrammesCommand extends TenantCommand {
  query: ListProgrammesQuery;
}
export type ListProgrammesResult = ProgrammeWire[];

export interface CreateProgrammeCommand extends TenantMutation {
  body: CreateProgrammeBody;
}
export type CreateProgrammeResult = ProgrammeWire;

export interface UpdateProgrammeCommand extends TenantMutation {
  programmeId: string;
  body: UpdateProgrammeBody;
}
export type UpdateProgrammeResult = ProgrammeWire;

export interface ListAcademicSessionsCommand extends TenantCommand {
  query: ListAcademicSessionsQuery;
}
export type ListAcademicSessionsResult = AcademicSessionWire[];

export interface CreateAcademicSessionCommand extends TenantMutation {
  body: CreateAcademicSessionBody;
}
export type CreateAcademicSessionResult = AcademicSessionWire;

export interface ChangeAcademicSessionStatusCommand extends TenantMutation {
  academicSessionId: string;
  body: ChangeAcademicSessionStatusBody;
}
export type ChangeAcademicSessionStatusResult = AcademicSessionWire;
