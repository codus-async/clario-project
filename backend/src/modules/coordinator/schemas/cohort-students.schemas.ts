import {
  CURSOR_PAGINATION_DEFAULT_LIMIT,
  CURSOR_PAGINATION_MAX_LIMIT,
  GuardianConsentStatus,
  ProjectArrangement,
  StudentCohortStatus,
  TopicProposalStatus,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-19 cohort-registration request-boundary schemas (REST Module C).
 * Shape only: presence, type, length, enum membership and unknown-field
 * rejection — so a client can never smuggle `institution_id`,
 * `programme_id` or `academic_session_id` (tenant and coordinator scope
 * come from the session + appointment, BR-01/BR-03, AC-F19-03). Capacity
 * (FR-039), duplicate registration (FR-060), email/matriculation
 * uniqueness, guardian-consent consistency and audit effects stay in the
 * service layer. Wire fields are snake_case; shared DTOs stay camelCase.
 */

/** `users.full_name` / `guardian_name` are VARCHAR(120); F-13 §D floor is 2. */
const FULL_NAME_MIN = 2;
const FULL_NAME_MAX = 120;
const EMAIL_MAX = 254;
/** Matriculation number is CITEXT; bound it like the F-13 institutional ID. */
const MATRICULATION_MAX = 100;
const SEARCH_MAX = 120;

const fullNameSchema = z
  .string()
  .trim()
  .min(
    FULL_NAME_MIN,
    `full_name must be at least ${String(FULL_NAME_MIN)} characters.`,
  )
  .max(
    FULL_NAME_MAX,
    `full_name must be at most ${String(FULL_NAME_MAX)} characters.`,
  );

const guardianNameSchema = z
  .string()
  .trim()
  .min(
    FULL_NAME_MIN,
    `guardian_name must be at least ${String(FULL_NAME_MIN)} characters.`,
  )
  .max(
    FULL_NAME_MAX,
    `guardian_name must be at most ${String(FULL_NAME_MAX)} characters.`,
  );

function emailSchema(field: string) {
  return z
    .string()
    .trim()
    .max(EMAIL_MAX, `${field} must be at most ${String(EMAIL_MAX)} characters.`)
    .pipe(z.email(`${field} must be a valid email address.`));
}

const matriculationNumberSchema = z
  .string()
  .trim()
  .min(1, "matriculation_number is required.")
  .max(
    MATRICULATION_MAX,
    `matriculation_number must be at most ${String(MATRICULATION_MAX)} characters.`,
  );

const guardianConsentStatusSchema = z.enum(GuardianConsentStatus);

/**
 * `GET /coordinator/students` (FR-062): cohort roster with search and
 * participation-status / allocation-type / topic-status filters, cursor
 * pagination consistent with the F-13 users directory.
 */
export const listCohortStudentsQuerySchema = z.strictObject({
  search: z.string().trim().min(1).max(SEARCH_MAX).optional(),
  cohort_status: z.enum(StudentCohortStatus).optional(),
  arrangement_type: z.enum(ProjectArrangement).optional(),
  topic_status: z.enum(TopicProposalStatus).optional(),
  cursor: z.uuid().optional(),
  limit: z.coerce
    .number()
    .int("limit must be an integer.")
    .min(1, "limit must be at least 1.")
    .max(
      CURSOR_PAGINATION_MAX_LIMIT,
      `limit must be at most ${String(CURSOR_PAGINATION_MAX_LIMIT)}.`,
    )
    .default(CURSOR_PAGINATION_DEFAULT_LIMIT),
});
export type ListCohortStudentsQuery = z.infer<
  typeof listCohortStudentsQuerySchema
>;

/**
 * `POST /coordinator/students` (FR-059), existing-student path: select an
 * existing STUDENT user of the institution. The matriculation number is
 * the user's institutional ID — it is not accepted again here, so the two
 * stored copies can never disagree at registration time.
 */
export const registerExistingCohortStudentBodySchema = z.strictObject({
  student_user_id: z.uuid(),
});
export type RegisterExistingCohortStudentBody = z.infer<
  typeof registerExistingCohortStudentBodySchema
>;

/**
 * `POST /coordinator/students` (FR-059), new-student path: the Coordinator
 * enters a new student record (full name, email, matriculation number,
 * under-18 indicator; optional guardian fields mirror F-13, record-only
 * per OD-22). The service creates the INVITED STUDENT user under the
 * capacity gate, affiliated to the programme's department.
 */
export const registerNewCohortStudentBodySchema = z.strictObject({
  full_name: fullNameSchema,
  email: emailSchema("email"),
  matriculation_number: matriculationNumberSchema,
  is_under_18: z.boolean().default(false),
  guardian_name: guardianNameSchema.nullable().optional(),
  guardian_email: emailSchema("guardian_email").nullable().optional(),
  guardian_consent_status: guardianConsentStatusSchema.optional(),
});
export type RegisterNewCohortStudentBody = z.infer<
  typeof registerNewCohortStudentBodySchema
>;

/**
 * One registration endpoint, two mutually exclusive shapes (FR-059). A body
 * mixing `student_user_id` with new-record fields, or carrying neither,
 * fails strict validation on both branches.
 */
export const registerCohortStudentBodySchema = z.union([
  registerExistingCohortStudentBodySchema,
  registerNewCohortStudentBodySchema,
]);
export type RegisterCohortStudentBody = z.infer<
  typeof registerCohortStudentBodySchema
>;

/**
 * `PATCH /coordinator/students/{registration_id}` (FR-062 record
 * correction; REST specifies no endpoint — documented deviation, plan
 * decision 4). Only the matriculation number is correctable here: it is
 * the registration record's own field, and the service keeps the user's
 * institutional ID in sync atomically. Identity fields (name, email,
 * department, guardian data) belong to the IA's F-13 surface; cohort
 * status and arrangement are system-managed by later steps.
 */
export const updateCohortStudentBodySchema = z.strictObject({
  matriculation_number: matriculationNumberSchema,
});
export type UpdateCohortStudentBody = z.infer<
  typeof updateCohortStudentBodySchema
>;

/** Shared `{registration_id}` path parameter for the per-student endpoints. */
export const cohortStudentIdParamsSchema = z.strictObject({
  registration_id: z.uuid(),
});
export type CohortStudentIdParams = z.infer<typeof cohortStudentIdParamsSchema>;

/**
 * `POST /coordinator/students/{registration_id}/remove` (FR-062 removal of
 * an unallocated, never-submitted registration; REST specifies no
 * endpoint — documented deviation, plan decision 4) takes no fields.
 */
export const removeCohortStudentBodySchema = z.strictObject({});
export type RemoveCohortStudentBody = z.infer<
  typeof removeCohortStudentBodySchema
>;

/**
 * `POST /coordinator/students/bulk-import` query (F-19 bulk cohort CSV,
 * Slice 4 Step 2). Mirrors the F-13 contract: dry-run is a query flag, not
 * a form field, so the multipart body carries exactly one file part; the
 * preview step is `?dry_run=true`, the confirm step repeats the upload
 * without it (stateless, no server-side staging of uploaded personal data).
 * REST folds bulk into `POST /coordinator/students`; the sub-route is the
 * documented deviation (plan decision 4).
 */
export const bulkImportCohortStudentsQuerySchema = z.strictObject({
  dry_run: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
});
export type BulkImportCohortStudentsQuery = z.infer<
  typeof bulkImportCohortStudentsQuerySchema
>;

/**
 * One parsed cohort CSV data row, after cell-level decoding (boolean flag,
 * empty optional cells as null). Field rules are identical to the
 * new-student registration shape; a row matching an existing STUDENT user
 * by email + matriculation number registers that user instead of creating
 * one, so the identity fields are always present in the file.
 */
export const bulkImportCohortStudentRowSchema = z.strictObject({
  full_name: fullNameSchema,
  email: emailSchema("email"),
  matriculation_number: matriculationNumberSchema,
  is_under_18: z.boolean(),
  guardian_name: guardianNameSchema.nullable(),
  guardian_email: emailSchema("guardian_email").nullable(),
  guardian_consent_status: guardianConsentStatusSchema.optional(),
});
export type BulkImportCohortStudentRow = z.infer<
  typeof bulkImportCohortStudentRowSchema
>;
