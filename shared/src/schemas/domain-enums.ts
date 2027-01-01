import { z } from "zod";

import {
  AcademicEntityStatus,
  AcademicSessionStatus,
  AssessmentSubmissionStatus,
  GuardianConsentStatus,
  ProjectArrangement,
  ProjectLifecycleStatus,
  ProjectMilestoneState,
  ProjectType,
  ResultApprovalStatus,
  RoleCode,
  StudentCohortStatus,
  SubscriptionStatus,
  SupervisionAssignmentStatus,
  SupervisorEligibilityStatus,
  TenantStatus,
  TopicProposalStatus,
  UserAccountStatus,
} from "../enums/contracts.js";

export const roleCodeSchema = z.enum(RoleCode);

/**
 * Roles assignable inside one institution (F-13/F-14): every `RoleCode`
 * except the tenant-less `PLATFORM_ADMIN`.
 */
export const institutionalRoleCodeSchema = z.enum([
  RoleCode.INSTITUTIONAL_ADMIN,
  RoleCode.PROJECT_COORDINATOR,
  RoleCode.PROJECT_SUPERVISOR,
  RoleCode.PROJECT_EXAMINER,
  RoleCode.STUDENT,
]);
export type InstitutionalRoleCode = z.infer<
  typeof institutionalRoleCodeSchema
>;

export const userAccountStatusSchema = z.enum(UserAccountStatus);

export const guardianConsentStatusSchema = z.enum(GuardianConsentStatus);

export const tenantStatusSchema = z.enum(TenantStatus);

export const subscriptionStatusSchema = z.enum(SubscriptionStatus);

export const projectLifecycleStatusSchema = z.enum(ProjectLifecycleStatus);

export const topicProposalStatusSchema = z.enum(TopicProposalStatus);

export const projectMilestoneStateSchema = z.enum(ProjectMilestoneState);

export const assessmentSubmissionStatusSchema = z.enum(
  AssessmentSubmissionStatus
);

export const resultApprovalStatusSchema = z.enum(ResultApprovalStatus);

export const academicEntityStatusSchema = z.enum(AcademicEntityStatus);

export const academicSessionStatusSchema = z.enum(AcademicSessionStatus);

export const supervisorEligibilityStatusSchema = z.enum(
  SupervisorEligibilityStatus,
);

// Slice 4 (F-19–F-24, F-27): cohort registration, allocation and supervision.
export const studentCohortStatusSchema = z.enum(StudentCohortStatus);

export const projectArrangementSchema = z.enum(ProjectArrangement);

export const projectTypeSchema = z.enum(ProjectType);

export const supervisionAssignmentStatusSchema = z.enum(
  SupervisionAssignmentStatus,
);
