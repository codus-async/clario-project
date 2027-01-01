import { z } from "zod";

import { SupervisorEligibilityStatus } from "../enums/contracts.js";

import {
  academicEntityStatusSchema,
  supervisorEligibilityStatusSchema,
} from "./domain-enums.js";
import { cursorPaginationMetaSchema } from "./pagination.js";
import { isoDateTimeUtcSchema } from "./scalars.js";

/**
 * F-15/F-16 shared DTO schemas (Module B): coordinator appointments and
 * supervisor records. CamelCase DTOs mirror the reference contracts; the
 * HTTP wire format stays snake_case, serialised by the backend institution
 * module.
 *
 * Decisions recorded here: multiple coordinators may share one
 * (Programme, Session) pair — replacement is revoke + appoint as two audited
 * actions (approved Slice 3 default); revoking an appointment does not remove
 * the PROJECT_COORDINATOR role (the IA removes it via F-14 once no active
 * appointments remain); "permitted supervision programmes" (FR-053) has no
 * model column and is deferred, so no such field exists in these DTOs and the
 * strict request schemas reject it.
 */

const uuidSchema = z.uuid();

/** `supervisor_records.academic_title` is VARCHAR(30) (e.g. "Prof.", "Dr."). */
const academicTitleSchema = z.string().trim().min(1).max(30);

/** Research specialization tags (FR-053, optional): bounded, duplicate-free. */
export const specializationTagsSchema = z
  .array(z.string().trim().min(1).max(50))
  .max(20)
  .refine(
    (tags) =>
      new Set(tags.map((tag) => tag.toLowerCase())).size === tags.length,
    { message: "specializationTags must not contain duplicates." },
  );

/** One coordinator appointment: exactly one (Programme, Session) (FR-050). */
export const coordinatorAppointmentDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  userId: uuidSchema,
  userFullName: z.string(),
  userEmail: z.string(),
  programmeId: uuidSchema,
  programmeName: z.string(),
  programmeCode: z.string(),
  academicSessionId: uuidSchema,
  academicSessionLabel: z.string(),
  status: academicEntityStatusSchema,
  appointedByUserId: uuidSchema,
  appointedAtUtc: isoDateTimeUtcSchema,
  revokedAtUtc: isoDateTimeUtcSchema.nullable(),
  revocationReason: z.string().max(500).nullable(),
  /** True when this appointment newly granted PROJECT_COORDINATOR (FR-051). */
  coordinatorRoleGranted: z.boolean(),
  mfaRequired: z.boolean(),
});
export type CoordinatorAppointmentDtoInput = z.infer<
  typeof coordinatorAppointmentDtoSchema
>;

export const coordinatorAppointmentListDtoSchema = z.object({
  items: z.array(coordinatorAppointmentDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type CoordinatorAppointmentListDtoInput = z.infer<
  typeof coordinatorAppointmentListDtoSchema
>;

/** `POST /institution/coordinator-appointments` (FR-049). */
export const appointCoordinatorRequestDtoSchema = z.object({
  userId: uuidSchema,
  programmeId: uuidSchema,
  academicSessionId: uuidSchema,
});
export type AppointCoordinatorRequestDtoInput = z.infer<
  typeof appointCoordinatorRequestDtoSchema
>;

/** `POST /institution/coordinator-appointments/{id}/revoke` (FR-052). */
export const revokeCoordinatorAppointmentRequestDtoSchema = z.object({
  revocationReason: z.string().trim().min(1).max(500).nullable().optional(),
});
export type RevokeCoordinatorAppointmentRequestDtoInput = z.infer<
  typeof revokeCoordinatorAppointmentRequestDtoSchema
>;

/** One supervisor record (FR-053); one per user per institution. */
export const supervisorRecordDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  userId: uuidSchema,
  fullName: z.string(),
  email: z.string(),
  institutionalIdNumber: z.string(),
  academicTitle: academicTitleSchema,
  primaryDepartmentId: uuidSchema,
  primaryDepartmentName: z.string(),
  specializationTags: specializationTagsSchema,
  eligibilityStatus: supervisorEligibilityStatusSchema,
  activeAssignedProjectsCount: z.number().int().nonnegative(),
  /** True when this write newly granted PROJECT_SUPERVISOR (FR-054). */
  supervisorRoleGranted: z.boolean(),
  createdAtUtc: isoDateTimeUtcSchema,
  updatedAtUtc: isoDateTimeUtcSchema,
});
export type SupervisorRecordDtoInput = z.infer<
  typeof supervisorRecordDtoSchema
>;

export const supervisorRecordListDtoSchema = z.object({
  items: z.array(supervisorRecordDtoSchema),
  ...cursorPaginationMetaSchema.shape,
});
export type SupervisorRecordListDtoInput = z.infer<
  typeof supervisorRecordListDtoSchema
>;

/**
 * `POST /institution/supervisors` (FR-053/FR-054). No permitted-programmes
 * field: FR-053's cross-department programme list has no model column and is
 * deferred until a schema change is approved.
 */
export const createSupervisorRecordRequestDtoSchema = z.object({
  userId: uuidSchema,
  academicTitle: academicTitleSchema,
  primaryDepartmentId: uuidSchema,
  specializationTags: specializationTagsSchema.default([]),
  eligibilityStatus: supervisorEligibilityStatusSchema.default(SupervisorEligibilityStatus.AVAILABLE),
});
export type CreateSupervisorRecordRequestDtoInput = z.infer<
  typeof createSupervisorRecordRequestDtoSchema
>;

/**
 * `PATCH /institution/supervisors/{id}` (FR-053/FR-055): partial update;
 * eligibility transitions are unrestricted (any-to-any), and returning to a
 * non-INACTIVE status re-grants PROJECT_SUPERVISOR if it was removed while
 * the record was INACTIVE (F-14 guard contract).
 */
export const updateSupervisorRecordRequestDtoSchema = z
  .object({
    academicTitle: academicTitleSchema.optional(),
    primaryDepartmentId: uuidSchema.optional(),
    specializationTags: specializationTagsSchema.optional(),
    eligibilityStatus: supervisorEligibilityStatusSchema.optional(),
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    { message: "At least one field must be provided." },
  );
export type UpdateSupervisorRecordRequestDtoInput = z.infer<
  typeof updateSupervisorRecordRequestDtoSchema
>;
