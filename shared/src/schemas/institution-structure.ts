import { z } from "zod";

import {
  academicEntityStatusSchema,
  academicSessionStatusSchema,
} from "./domain-enums.js";
import { ianaTimezoneSchema, isoDateTimeUtcSchema } from "./scalars.js";

/**
 * F-09–F-12 shared DTO schemas (Module B). These mirror the camelCase
 * `FacultyDto` / `DepartmentDto` / `ProgrammeDto` / `AcademicSessionDto`
 * contracts so client and backend validate the same shapes; the HTTP wire
 * format stays snake_case (REST Module B), serialised by the backend
 * institution module.
 */

const uuidSchema = z.uuid();
const isoDateSchema = z.iso.date();

export const facultyDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  name: z.string().min(2).max(150),
  code: z.string().min(2).max(20),
  description: z.string().nullable(),
  status: academicEntityStatusSchema,
  activeDepartmentsCount: z.number().int().nonnegative(),
});
export type FacultyDtoInput = z.infer<typeof facultyDtoSchema>;

export const departmentDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  facultyId: uuidSchema,
  facultyName: z.string(),
  name: z.string().min(2).max(150),
  code: z.string().min(2).max(20),
  description: z.string().nullable(),
  status: academicEntityStatusSchema,
  activeProgrammesCount: z.number().int().nonnegative(),
});
export type DepartmentDtoInput = z.infer<typeof departmentDtoSchema>;

export const programmeDtoSchema = z.object({
  id: uuidSchema,
  institutionId: uuidSchema,
  facultyId: uuidSchema,
  departmentId: uuidSchema,
  departmentName: z.string(),
  name: z.string().min(2).max(150),
  code: z.string().min(2).max(25),
  degreeAwardTitle: z.string().max(40).nullable(),
  projectGuidelinesMarkdown: z.string().nullable(),
  status: academicEntityStatusSchema,
});
export type ProgrammeDtoInput = z.infer<typeof programmeDtoSchema>;

export const academicSessionDtoSchema = z
  .object({
    id: uuidSchema,
    institutionId: uuidSchema,
    sessionLabel: z.string().min(4).max(50),
    startDate: isoDateSchema,
    endDate: isoDateSchema,
    status: academicSessionStatusSchema,
    institutionTimezone: ianaTimezoneSchema,
    closedAtUtc: isoDateTimeUtcSchema.nullable(),
    closedByUserId: uuidSchema.nullable(),
  })
  .refine((value) => value.endDate > value.startDate, {
    message: "endDate must be strictly after startDate (FR-035).",
    path: ["endDate"],
  });
export type AcademicSessionDtoInput = z.infer<typeof academicSessionDtoSchema>;
