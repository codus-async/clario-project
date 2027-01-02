import {
  AcademicEntityStatus,
  AcademicSessionStatus,
  ProjectLifecycleStatus,
  ProjectType,
  RoleCode,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { assertAcademicScopeWritable } from "./coordinator-scope.js";
import type {
  CoordinatorScope,
  ProjectAccess,
  ProjectRelationship,
} from "./coordinator.types.js";

type Tx = Prisma.TransactionClient;

/**
 * Per-project authorization (SEC-11/SEC-12, Step 0 enabler).
 *
 * The PEP enforces tenant, role context, coordinator appointment binding
 * and BR-25 confidentiality, but it cannot know whether this student owns
 * this project or this supervisor is assigned to it. Every
 * `/api/v1/projects/{id}/*` route (and coordinator project mutations in
 * Steps 5–6) resolves access through {@link loadProjectAccess} inside its
 * tenant transaction: relationship grants access, role alone never does.
 *
 * - Student: a cohort registration on the project (individual owner, or
 *   active group member; the single designated submitter is flagged for
 *   BR-08 formal-submission authority).
 * - Supervisor: the ACTIVE `project_supervision_history` row — not the
 *   denormalized `current_supervisor_user_id` — so reassignment revokes
 *   the former supervisor the moment history flips (AC-F27-01).
 * - Coordinator: the loaded appointment scope's programme/session must
 *   match the project's (BR-03); the caller passes the
 *   `loadCoordinatorScope` result, never client-supplied scope.
 * - Examiner (SEC-13, F-50): the ACTIVE `examiner_appointments` row,
 *   but ONLY when the caller opts in via `includeExaminer` — the
 *   examination package and the F-77 final-document download. Every
 *   other surface (workspace, topic, versions, discussions,
 *   extensions, shared docs, roster) resolves without the opt-in, so
 *   an appointed examiner is denied there exactly like an unassigned
 *   user (BR-17 blindness: no intermediate drafts or supervisory
 *   feedback, AC-F77-03). Removal flips the row off ACTIVE, so access
 *   ends immediately (AC-F50-03).
 * - IA/PA and every other role: no relationship, denied. (PEP
 *   confidentiality already blocks IA/PA on academic subroutes; this is
 *   the defence-in-depth denial on metadata-shaped routes, decision 14.)
 *
 * A project id from another tenant is invisible under RLS and reads as
 * 404, indistinguishable from a nonexistent project.
 */

export interface LoadProjectAccessInput {
  institutionId: string;
  projectId: string;
  userId: string;
  activeRole: RoleCode;
  /** Required when `activeRole` is PROJECT_COORDINATOR (BR-03). */
  coordinatorScope?: CoordinatorScope;
  /**
   * Opt-in examiner relationship (SEC-13): only the F-50 package and
   * F-77 final-document download pass this. Default false keeps every
   * blindness surface examiner-denied (BR-17).
   */
  includeExaminer?: boolean;
}

function accessDenied(): AppError {
  return new AppError(
    ERROR_CODES.OUT_OF_ASSIGNMENT_SCOPE,
    "This project is outside your assignment scope (SEC-11, SEC-12, SEC-13).",
  );
}

export async function loadProjectAccess(
  tx: Tx,
  input: LoadProjectAccessInput,
): Promise<ProjectAccess> {
  const project = await tx.projects.findFirst({
    where: { id: input.projectId, institution_id: input.institutionId },
    select: {
      id: true,
      institution_id: true,
      programme_id: true,
      academic_session_id: true,
      project_type: true,
      lifecycle_status: true,
      current_supervisor_user_id: true,
    },
  });
  if (project === null) {
    throw new AppError(
      ERROR_CODES.RESOURCE_NOT_FOUND,
      "Project not found.",
    );
  }

  const programme = await tx.programmes.findFirst({
    where: { id: project.programme_id, institution_id: input.institutionId },
    select: { status: true },
  });
  const session = await tx.academic_sessions.findFirst({
    where: {
      id: project.academic_session_id,
      institution_id: input.institutionId,
    },
    select: { status: true },
  });
  if (programme === null || session === null) {
    throw accessDenied();
  }

  const base = {
    project: {
      id: project.id,
      institutionId: project.institution_id,
      programmeId: project.programme_id,
      programmeStatus: programme.status as AcademicEntityStatus,
      academicSessionId: project.academic_session_id,
      academicSessionStatus: session.status as AcademicSessionStatus,
      projectType: project.project_type as ProjectType,
      lifecycleStatus: project.lifecycle_status as ProjectLifecycleStatus,
      currentSupervisorUserId: project.current_supervisor_user_id,
    },
    isDesignatedSubmitter: false,
    studentRegistrationId: null,
    groupId: null,
    examinerAppointmentId: null,
  };

  switch (input.activeRole) {
    case RoleCode.STUDENT: {
      const registration =
        await tx.student_project_registrations.findFirst({
          where: {
            institution_id: input.institutionId,
            project_id: project.id,
            student_user_id: input.userId,
          },
          select: { id: true, group_id: true, arrangement_type: true },
        });
      if (registration === null) {
        throw accessDenied();
      }
      if (project.project_type === ProjectType.INDIVIDUAL) {
        return {
          ...base,
          relationship: "OWNER_STUDENT",
          studentRegistrationId: registration.id,
        };
      }
      const member = await tx.project_group_members.findFirst({
        where: {
          institution_id: input.institutionId,
          project_id: project.id,
          student_registration_id: registration.id,
          student_user_id: input.userId,
          member_status: "ACTIVE",
        },
        select: { group_id: true, is_designated_submitter: true },
      });
      if (member === null) {
        throw accessDenied();
      }
      return {
        ...base,
        relationship: member.is_designated_submitter
          ? "DESIGNATED_SUBMITTER"
          : "GROUP_MEMBER",
        isDesignatedSubmitter: member.is_designated_submitter,
        studentRegistrationId: registration.id,
        groupId: member.group_id,
      };
    }
    case RoleCode.PROJECT_SUPERVISOR: {
      const assignment = await tx.project_supervision_history.findFirst({
        where: {
          institution_id: input.institutionId,
          project_id: project.id,
          supervisor_user_id: input.userId,
          assignment_status: "ACTIVE",
        },
        select: { id: true },
      });
      if (assignment === null) {
        throw accessDenied();
      }
      return { ...base, relationship: "ASSIGNED_SUPERVISOR" };
    }
    case RoleCode.PROJECT_COORDINATOR: {
      const scope = input.coordinatorScope;
      if (
        scope === undefined ||
        scope.institutionId !== input.institutionId ||
        scope.coordinatorUserId !== input.userId ||
        scope.programmeId !== project.programme_id ||
        scope.academicSessionId !== project.academic_session_id
      ) {
        throw accessDenied();
      }
      return { ...base, relationship: "COORDINATOR_OF_SCOPE" };
    }
    case RoleCode.PROJECT_EXAMINER: {
      if (input.includeExaminer !== true) {
        throw accessDenied();
      }
      const appointment = await tx.examiner_appointments.findFirst({
        where: {
          institution_id: input.institutionId,
          project_id: project.id,
          examiner_user_id: input.userId,
          status: "ACTIVE",
        },
        select: { id: true },
      });
      if (appointment === null) {
        throw accessDenied();
      }
      // BR-16 backstop: a current/former supervisor can never examine
      // (appointment trigger + service pre-check enforce this; if the
      // data ever disagrees, access fails closed).
      const supervision = await tx.project_supervision_history.findFirst({
        where: {
          institution_id: input.institutionId,
          project_id: project.id,
          supervisor_user_id: input.userId,
        },
        select: { id: true },
      });
      if (supervision !== null) {
        throw accessDenied();
      }
      return {
        ...base,
        relationship: "ASSIGNED_EXAMINER",
        examinerAppointmentId: appointment.id,
      };
    }
    default:
      throw accessDenied();
  }
}

/**
 * Restricts resolved access to the relationships a route serves (e.g. topic
 * decisions are ASSIGNED_SUPERVISOR only, BR-26 coordinator read-only).
 */
export function assertProjectRelationship(
  access: ProjectAccess,
  allowed: readonly ProjectRelationship[],
): void {
  if (!allowed.includes(access.relationship)) {
    throw accessDenied();
  }
}

/**
 * BR-08 formal-submission authority: the individual owner or the group's
 * single designated submitter. A non-designated group member gets the
 * documented `BR_08_DESIGNATED_SUBMITTER_ONLY` conflict; any other
 * relationship is a plain scope denial.
 */
export function assertFormalSubmitter(access: ProjectAccess): void {
  if (
    access.relationship === "OWNER_STUDENT" ||
    access.relationship === "DESIGNATED_SUBMITTER"
  ) {
    return;
  }
  if (access.relationship === "GROUP_MEMBER") {
    throw new AppError(
      ERROR_CODES.BR_08_DESIGNATED_SUBMITTER_ONLY,
      "Only the group's designated submitter may make formal submissions for the group (BR-08).",
    );
  }
  throw accessDenied();
}

/**
 * Write guard for student/supervisor project mutations (topic submission,
 * decision, alternative response): same AC-F12-03 rule as coordinator
 * writes, keyed on the project's own programme/session statuses.
 */
export function assertProjectWritable(access: ProjectAccess): void {
  assertAcademicScopeWritable(access.project);
}
