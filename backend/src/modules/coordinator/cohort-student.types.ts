import type { TenantContext } from "../../infrastructure/database/tenant-transaction.js";
import type {
  BulkCohortImportReportWire,
  CohortStudentListWire,
  CohortStudentWire,
} from "./cohort-student.serializer.js";
import type { CoordinatorActor } from "./coordinator.types.js";
import type {
  ListCohortStudentsQuery,
  RegisterCohortStudentBody,
  UpdateCohortStudentBody,
} from "./schemas/cohort-students.schemas.js";

/**
 * F-19 commands. Every command carries the session's tenant and the
 * appointment binding explicitly: `institutionId` and `appointmentId`
 * come from the authenticated session (never path/body, BR-01/BR-03) and
 * the service re-loads the appointment in-transaction for the
 * authoritative (Programme, Session) scope. No command has a
 * programme/session field a client could supply (AC-F19-03).
 */
interface CoordinatorCommand {
  institutionId: string;
  tenantContext: TenantContext;
  actor: CoordinatorActor;
  appointmentId: string;
}

export interface ListCohortStudentsCommand extends CoordinatorCommand {
  query: ListCohortStudentsQuery;
}
export type ListCohortStudentsResult = CohortStudentListWire;

export interface RegisterCohortStudentCommand extends CoordinatorCommand {
  body: RegisterCohortStudentBody;
}
export type RegisterCohortStudentResult = CohortStudentWire;

export interface UpdateCohortStudentCommand extends CoordinatorCommand {
  registrationId: string;
  body: UpdateCohortStudentBody;
}
export type UpdateCohortStudentResult = CohortStudentWire;

export interface RemoveCohortStudentCommand extends CoordinatorCommand {
  registrationId: string;
}
export type RemoveCohortStudentResult = CohortStudentWire;

/**
 * Bulk cohort CSV import (F-19, Step 2): the decoded CSV text plus the
 * dry-run flag from the query string. Scope is still only the appointment
 * binding — the file itself can never name a programme/session (BR-03).
 */
export interface BulkImportCohortStudentsCommand extends CoordinatorCommand {
  csvText: string;
  dryRun: boolean;
}
export type BulkImportCohortStudentsResult = BulkCohortImportReportWire;
