import {
  AcademicEntityStatus,
  AcademicSessionStatus,
  isValidIanaTimezone,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-09–F-12 request-boundary schemas (REST §4.1 Module B). Shape only:
 * presence, type, length, enum membership, date ordering and unknown-field
 * rejection — so a client can never smuggle `institution_id` (tenant comes
 * from the session, BR-01) or a programme `faculty_id` (derived from the
 * Department, FR-031). Uniqueness, parent status, archive guards and audit
 * effects stay in the service layer. Wire fields are snake_case, matching
 * the F-01/F-02/F-03 modules; shared DTOs stay camelCase.
 */

/** `faculties|departments|programmes.name` is VARCHAR(150); spec floor is 2. */
const NAME_MIN = 2;
const NAME_MAX = 150;
/** DB CHECKs: faculty/department code 2–20, programme code 2–25 (CITEXT). */
const CODE_MIN = 2;
const FACULTY_DEPARTMENT_CODE_MAX = 20;
const PROGRAMME_CODE_MAX = 25;
/** `description` is TEXT; cap the boundary so a row cannot arrive unbounded. */
const DESCRIPTION_MAX = 2000;
/** `programmes.degree_award_title` is VARCHAR(40). */
const DEGREE_AWARD_TITLE_MAX = 40;
/** `programmes.project_guidelines_markdown` is TEXT; bounded at the edge. */
const GUIDELINES_MAX = 20_000;
/** `academic_sessions.session_label` is VARCHAR(50); spec floor is 4. */
const SESSION_LABEL_MIN = 4;
const SESSION_LABEL_MAX = 50;
/** `institutions.timezone_iana` is VARCHAR(64). */
const TIMEZONE_MAX = 64;

function nameSchema(field: string) {
  return z
    .string()
    .trim()
    .min(NAME_MIN, `${field} must be at least ${String(NAME_MIN)} characters.`)
    .max(NAME_MAX, `${field} must be at most ${String(NAME_MAX)} characters.`);
}

function codeSchema(max: number) {
  return z
    .string()
    .trim()
    .min(CODE_MIN, `code must be at least ${String(CODE_MIN)} characters.`)
    .max(max, `code must be at most ${String(max)} characters.`)
    // CITEXT storage; canonicalise display/log casing (F-02 precedent).
    .transform((value) => value.toUpperCase());
}

const descriptionSchema = z
  .string()
  .trim()
  .max(
    DESCRIPTION_MAX,
    `description must be at most ${String(DESCRIPTION_MAX)} characters.`,
  )
  .transform((value) => (value.length === 0 ? null : value));

const degreeAwardTitleSchema = z
  .string()
  .trim()
  .max(
    DEGREE_AWARD_TITLE_MAX,
    `degree_award_title must be at most ${String(DEGREE_AWARD_TITLE_MAX)} characters.`,
  )
  .transform((value) => (value.length === 0 ? null : value));

const guidelinesSchema = z
  .string()
  .max(
    GUIDELINES_MAX,
    `project_guidelines_markdown must be at most ${String(GUIDELINES_MAX)} characters.`,
  )
  .transform((value) => (value.trim().length === 0 ? null : value));

const entityStatusSchema = z.enum(AcademicEntityStatus);

function atLeastOneField<T extends Record<string, unknown>>(schema: z.ZodType<T>) {
  return schema.refine(
    (value) => Object.values(value).some((field) => field !== undefined),
    "At least one field must be provided.",
  );
}

// ---------------------------------------------------------------------------
// Profile / timezone (FR-036)
// ---------------------------------------------------------------------------

/** `PATCH /institution/timezone` (FR-036, BR-NEW-01). */
export const updateTimezoneBodySchema = z.strictObject({
  timezone_iana: z
    .string()
    .trim()
    .min(1, "timezone_iana is required.")
    .max(
      TIMEZONE_MAX,
      `timezone_iana must be at most ${String(TIMEZONE_MAX)} characters.`,
    )
    .refine(
      isValidIanaTimezone,
      "timezone_iana must be a valid IANA timezone identifier.",
    ),
});
export type UpdateTimezoneBody = z.infer<typeof updateTimezoneBodySchema>;

// ---------------------------------------------------------------------------
// Faculties (F-09)
// ---------------------------------------------------------------------------

export const createFacultyBodySchema = z.strictObject({
  name: nameSchema("name"),
  code: codeSchema(FACULTY_DEPARTMENT_CODE_MAX),
  description: descriptionSchema.nullable().optional(),
  status: entityStatusSchema.default(AcademicEntityStatus.ACTIVE),
});
export type CreateFacultyBody = z.infer<typeof createFacultyBodySchema>;

export const updateFacultyBodySchema = atLeastOneField(
  z.strictObject({
    name: nameSchema("name").optional(),
    code: codeSchema(FACULTY_DEPARTMENT_CODE_MAX).optional(),
    description: descriptionSchema.nullable().optional(),
    status: entityStatusSchema.optional(),
  }),
);
export type UpdateFacultyBody = z.infer<typeof updateFacultyBodySchema>;

export const facultyIdParamsSchema = z.strictObject({ faculty_id: z.uuid() });
export type FacultyIdParams = z.infer<typeof facultyIdParamsSchema>;

export const listFacultiesQuerySchema = z.strictObject({
  status: entityStatusSchema.optional(),
});
export type ListFacultiesQuery = z.infer<typeof listFacultiesQuerySchema>;

// ---------------------------------------------------------------------------
// Departments (F-10)
// ---------------------------------------------------------------------------

export const createDepartmentBodySchema = z.strictObject({
  faculty_id: z.uuid(),
  name: nameSchema("name"),
  code: codeSchema(FACULTY_DEPARTMENT_CODE_MAX),
  description: descriptionSchema.nullable().optional(),
  status: entityStatusSchema.default(AcademicEntityStatus.ACTIVE),
});
export type CreateDepartmentBody = z.infer<typeof createDepartmentBodySchema>;

export const updateDepartmentBodySchema = atLeastOneField(
  z.strictObject({
    faculty_id: z.uuid().optional(),
    name: nameSchema("name").optional(),
    code: codeSchema(FACULTY_DEPARTMENT_CODE_MAX).optional(),
    description: descriptionSchema.nullable().optional(),
    status: entityStatusSchema.optional(),
  }),
);
export type UpdateDepartmentBody = z.infer<typeof updateDepartmentBodySchema>;

export const departmentIdParamsSchema = z.strictObject({
  department_id: z.uuid(),
});
export type DepartmentIdParams = z.infer<typeof departmentIdParamsSchema>;

export const listDepartmentsQuerySchema = z.strictObject({
  status: entityStatusSchema.optional(),
  faculty_id: z.uuid().optional(),
});
export type ListDepartmentsQuery = z.infer<typeof listDepartmentsQuerySchema>;

// ---------------------------------------------------------------------------
// Programmes (F-11)
// ---------------------------------------------------------------------------

export const createProgrammeBodySchema = z.strictObject({
  department_id: z.uuid(),
  name: nameSchema("name"),
  code: codeSchema(PROGRAMME_CODE_MAX),
  degree_award_title: degreeAwardTitleSchema.nullable().optional(),
  project_guidelines_markdown: guidelinesSchema.nullable().optional(),
  status: entityStatusSchema.default(AcademicEntityStatus.ACTIVE),
});
export type CreateProgrammeBody = z.infer<typeof createProgrammeBodySchema>;

export const updateProgrammeBodySchema = atLeastOneField(
  z.strictObject({
    department_id: z.uuid().optional(),
    name: nameSchema("name").optional(),
    code: codeSchema(PROGRAMME_CODE_MAX).optional(),
    degree_award_title: degreeAwardTitleSchema.nullable().optional(),
    project_guidelines_markdown: guidelinesSchema.nullable().optional(),
    status: entityStatusSchema.optional(),
  }),
);
export type UpdateProgrammeBody = z.infer<typeof updateProgrammeBodySchema>;

export const programmeIdParamsSchema = z.strictObject({
  programme_id: z.uuid(),
});
export type ProgrammeIdParams = z.infer<typeof programmeIdParamsSchema>;

export const listProgrammesQuerySchema = z.strictObject({
  status: entityStatusSchema.optional(),
  department_id: z.uuid().optional(),
  faculty_id: z.uuid().optional(),
});
export type ListProgrammesQuery = z.infer<typeof listProgrammesQuerySchema>;

// ---------------------------------------------------------------------------
// Academic sessions (F-12)
// ---------------------------------------------------------------------------

const sessionLabelSchema = z
  .string()
  .trim()
  .min(
    SESSION_LABEL_MIN,
    `session_label must be at least ${String(SESSION_LABEL_MIN)} characters.`,
  )
  .max(
    SESSION_LABEL_MAX,
    `session_label must be at most ${String(SESSION_LABEL_MAX)} characters.`,
  );

const isoDateSchema = z.iso.date("must be a valid date (YYYY-MM-DD).");

/**
 * A session is created UPCOMING or ACTIVE (AC-F12-01 creates ACTIVE);
 * CLOSED is only reachable through the status endpoint so `closed_at` /
 * `closed_by` are always recorded (FR-037).
 */
const initialSessionStatusSchema = z.enum([
  AcademicSessionStatus.UPCOMING,
  AcademicSessionStatus.ACTIVE,
]);

export const createAcademicSessionBodySchema = z
  .strictObject({
    session_label: sessionLabelSchema,
    start_date: isoDateSchema,
    end_date: isoDateSchema,
    status: initialSessionStatusSchema.default(AcademicSessionStatus.UPCOMING),
  })
  .refine((value) => value.end_date > value.start_date, {
    message: "end_date must be strictly after start_date (FR-035).",
    path: ["end_date"],
  });
export type CreateAcademicSessionBody = z.infer<
  typeof createAcademicSessionBodySchema
>;

/** `POST /institution/academic-sessions/{id}/status` (FR-037). */
export const changeAcademicSessionStatusBodySchema = z.strictObject({
  status: z.enum(AcademicSessionStatus),
});
export type ChangeAcademicSessionStatusBody = z.infer<
  typeof changeAcademicSessionStatusBodySchema
>;

export const academicSessionIdParamsSchema = z.strictObject({
  academic_session_id: z.uuid(),
});
export type AcademicSessionIdParams = z.infer<
  typeof academicSessionIdParamsSchema
>;

export const listAcademicSessionsQuerySchema = z.strictObject({
  status: z.enum(AcademicSessionStatus).optional(),
});
export type ListAcademicSessionsQuery = z.infer<
  typeof listAcademicSessionsQuerySchema
>;
