import {
  AcademicEntityStatus,
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  SupervisorEligibilityStatus,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-15/F-16 request-boundary schemas (REST §4.1 Module B). Shape only;
 * tenancy, account status, programme/session/department state, duplicates
 * and role auto-grants stay in the service. Strict objects reject unknown
 * fields — notably `permitted_programme_ids` (FR-053): permitted supervision
 * programmes have no model column and are deferred, never silently dropped.
 * Wire fields are snake_case, matching the F-09–F-14 schemas.
 */

const limitSchema = z.coerce
  .number()
  .int("limit must be an integer.")
  .min(1, "limit must be at least 1.")
  .max(
    CURSOR_PAGINATION_MAX_LIMIT,
    `limit must be at most ${String(CURSOR_PAGINATION_MAX_LIMIT)}.`,
  )
  .default(CURSOR_PAGINATION_DEFAULT_LIMIT);

const academicTitleSchema = z
  .string()
  .trim()
  .min(1, "academic_title is required.")
  .max(30, "academic_title must be at most 30 characters.");

const specializationTagsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "specialization_tags entries must not be empty.")
      .max(50, "specialization_tags entries must be at most 50 characters."),
  )
  .max(20, "specialization_tags must contain at most 20 tags.")
  .refine(
    (tags) =>
      new Set(tags.map((tag) => tag.toLowerCase())).size === tags.length,
    { message: "specialization_tags must not contain duplicates." },
  );

/** `GET /institution/coordinator-appointments` filters (FR-049/FR-050). */
export const listCoordinatorAppointmentsQuerySchema = z.strictObject({
  programme_id: z.uuid().optional(),
  academic_session_id: z.uuid().optional(),
  user_id: z.uuid().optional(),
  status: z.enum(AcademicEntityStatus).optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type ListCoordinatorAppointmentsQuery = z.infer<
  typeof listCoordinatorAppointmentsQuerySchema
>;

/** `POST /institution/coordinator-appointments` (FR-049, BR-03). */
export const createCoordinatorAppointmentBodySchema = z.strictObject({
  user_id: z.uuid(),
  programme_id: z.uuid(),
  academic_session_id: z.uuid(),
});
export type CreateCoordinatorAppointmentBody = z.infer<
  typeof createCoordinatorAppointmentBodySchema
>;

export const coordinatorAppointmentIdParamsSchema = z.strictObject({
  appointment_id: z.uuid(),
});
export type CoordinatorAppointmentIdParams = z.infer<
  typeof coordinatorAppointmentIdParamsSchema
>;

/**
 * `POST /institution/coordinator-appointments/{id}/revoke` (FR-052). The
 * reason is optional and recorded on the appointment + audit; revoking an
 * already-revoked appointment is an idempotent no-op in the service.
 */
export const revokeCoordinatorAppointmentBodySchema = z.strictObject({
  revocation_reason: z
    .string()
    .trim()
    .min(1, "revocation_reason must not be empty when provided.")
    .max(500, "revocation_reason must be at most 500 characters.")
    .nullable()
    .optional(),
});
export type RevokeCoordinatorAppointmentBody = z.infer<
  typeof revokeCoordinatorAppointmentBodySchema
>;

/** `GET /institution/supervisors` filters (FR-053/FR-055). */
export const listSupervisorsQuerySchema = z.strictObject({
  eligibility_status: z.enum(SupervisorEligibilityStatus).optional(),
  department_id: z.uuid().optional(),
  user_id: z.uuid().optional(),
  cursor: z.uuid().optional(),
  limit: limitSchema,
});
export type ListSupervisorsQuery = z.infer<typeof listSupervisorsQuerySchema>;

/** `POST /institution/supervisors` (FR-053, FR-054). */
export const createSupervisorBodySchema = z.strictObject({
  user_id: z.uuid(),
  academic_title: academicTitleSchema,
  primary_department_id: z.uuid(),
  specialization_tags: specializationTagsSchema.default([]),
  eligibility_status: z
    .enum(SupervisorEligibilityStatus)
    .default(SupervisorEligibilityStatus.AVAILABLE),
});
export type CreateSupervisorBody = z.infer<typeof createSupervisorBodySchema>;

export const supervisorIdParamsSchema = z.strictObject({
  supervisor_record_id: z.uuid(),
});
export type SupervisorIdParams = z.infer<typeof supervisorIdParamsSchema>;

/**
 * `PATCH /institution/supervisors/{id}` (FR-053, FR-055): partial update,
 * at least one field; eligibility transitions are unrestricted.
 */
export const updateSupervisorBodySchema = z
  .strictObject({
    academic_title: academicTitleSchema.optional(),
    primary_department_id: z.uuid().optional(),
    specialization_tags: specializationTagsSchema.optional(),
    eligibility_status: z.enum(SupervisorEligibilityStatus).optional(),
  })
  .refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    "At least one field must be provided.",
  );
export type UpdateSupervisorBody = z.infer<typeof updateSupervisorBodySchema>;
