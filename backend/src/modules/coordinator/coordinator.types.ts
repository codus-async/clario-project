import type {
  AcademicEntityStatus,
  AcademicSessionStatus,
  ProjectLifecycleStatus,
  ProjectType,
  RoleCode,
} from "@clario/shared-contracts";

import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";

/**
 * Slice 4 coordinator module types (Modules C/D, F-19–F-24 + F-27).
 *
 * Tenant and coordinator scope always come from the authenticated session
 * and the re-loaded appointment (BR-01/BR-03) — no command type here has a
 * programme/session field a client could supply.
 */

/** The authenticated actor an operation is attributed to (audit columns). */
export interface CoordinatorActor {
  userId: string;
  activeRole: RoleCode;
  /** Source IP as seen by the API, or `null` when unavailable. */
  ip: string | null;
}

/**
 * Authoritative coordinator scope, re-loaded from the appointment row
 * inside the tenant transaction by `loadCoordinatorScope`. Programme and
 * session names/labels/statuses are the database values at request time,
 * never the cached session copies.
 */
export interface CoordinatorScope {
  institutionId: string;
  appointmentId: string;
  coordinatorUserId: string;
  programmeId: string;
  programmeName: string;
  programmeCode: string;
  programmeStatus: AcademicEntityStatus;
  departmentId: string;
  academicSessionId: string;
  academicSessionLabel: string;
  academicSessionStatus: AcademicSessionStatus;
}

/** Controller-side gate result: session tenant + appointment binding. */
export interface CoordinatorRequestScope {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

/**
 * How the caller relates to one project (SEC-11/SEC-12). Access is granted
 * by relationship, never by role alone: an unassigned supervisor, an
 * out-of-scope coordinator and any IA/PA context resolve to no
 * relationship and are denied by `loadProjectAccess`.
 */
export type ProjectRelationship =
  | "OWNER_STUDENT"
  | "GROUP_MEMBER"
  | "DESIGNATED_SUBMITTER"
  | "ASSIGNED_SUPERVISOR"
  | "COORDINATOR_OF_SCOPE"
  | "ASSIGNED_EXAMINER";

/** One project's identity and scope, as loaded for authorization. */
export interface ProjectAccessProject {
  id: string;
  institutionId: string;
  programmeId: string;
  programmeStatus: AcademicEntityStatus;
  academicSessionId: string;
  academicSessionStatus: AcademicSessionStatus;
  projectType: ProjectType;
  lifecycleStatus: ProjectLifecycleStatus;
  currentSupervisorUserId: string | null;
}

/** Resolved per-project access for one caller. */
export interface ProjectAccess {
  project: ProjectAccessProject;
  relationship: ProjectRelationship;
  /** True only for the group's single designated submitter (BR-08). */
  isDesignatedSubmitter: boolean;
  /** The caller's cohort registration on this project, when a student. */
  studentRegistrationId: string | null;
  /** The project's group, when a GROUP project the caller belongs to. */
  groupId: string | null;
  /** The ACTIVE examiner appointment, when ASSIGNED_EXAMINER (SEC-13). */
  examinerAppointmentId: string | null;
}
