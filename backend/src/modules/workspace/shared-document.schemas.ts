import {
  SHARED_DOCUMENT_REVISION_NOTES_MAX_LENGTH,
  SHARED_DOCUMENT_TITLE_MAX_LENGTH,
  SHARED_DOCUMENT_TITLE_MIN_LENGTH,
} from "@clario/shared-contracts";
import { z } from "zod";

/**
 * F-37 shared group document boundary schemas (Slice 5 Step 5).
 * Multipart text fields for uploads; JSON for patch/promote. Scope
 * (programme/session/tenant/project) is never accepted from the
 * client (BR-03) — the group id in the path resolves the project.
 */

export const groupParamsSchema = z.object({ group_id: z.uuid() }).strict();
export type GroupParams = z.infer<typeof groupParamsSchema>;

export const groupDocumentParamsSchema = z
  .object({ group_id: z.uuid(), document_id: z.uuid() })
  .strict();
export type GroupDocumentParams = z.infer<typeof groupDocumentParamsSchema>;

const optionalTrimmedText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) =>
      value === undefined || value === "" ? undefined : value,
    );

export const createSharedDocumentBodySchema = z
  .object({
    document_title: z
      .string()
      .trim()
      .min(SHARED_DOCUMENT_TITLE_MIN_LENGTH)
      .max(SHARED_DOCUMENT_TITLE_MAX_LENGTH),
    target_milestone_id: z.uuid().optional(),
    revision_notes: optionalTrimmedText(
      SHARED_DOCUMENT_REVISION_NOTES_MAX_LENGTH,
    ),
  })
  .strict();
export type CreateSharedDocumentBody = z.infer<
  typeof createSharedDocumentBodySchema
>;

export const reviseSharedDocumentBodySchema = z
  .object({
    revision_notes: optionalTrimmedText(
      SHARED_DOCUMENT_REVISION_NOTES_MAX_LENGTH,
    ),
  })
  .strict();
export type ReviseSharedDocumentBody = z.infer<
  typeof reviseSharedDocumentBodySchema
>;

export const patchSharedDocumentBodySchema = z
  .object({
    document_title: z
      .string()
      .trim()
      .min(SHARED_DOCUMENT_TITLE_MIN_LENGTH)
      .max(SHARED_DOCUMENT_TITLE_MAX_LENGTH)
      .optional(),
    target_milestone_id: z.uuid().nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.document_title !== undefined ||
      value.target_milestone_id !== undefined,
    { message: "At least one metadata field must be supplied." },
  );
export type PatchSharedDocumentBody = z.infer<
  typeof patchSharedDocumentBodySchema
>;

export const promoteSharedDocumentBodySchema = z
  .object({
    milestone_id: z.uuid(),
    revision_number: z.number().int().positive().optional(),
    submission_notes: optionalTrimmedText(2000),
    revision_summary: z
      .string()
      .trim()
      .max(2000)
      .optional()
      .transform((value) =>
        value === undefined || value === "" ? undefined : value,
      )
      .refine(
        (value) => value === undefined || value.length >= 10,
        "Revision summary must be at least 10 characters.",
      ),
  })
  .strict();
export type PromoteSharedDocumentBody = z.infer<
  typeof promoteSharedDocumentBodySchema
>;

export const listSharedDocumentsQuerySchema = z
  .object({
    status: z.enum(["ACTIVE", "ARCHIVED", "ALL"]).default("ACTIVE"),
    target_milestone_id: z.uuid().optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.coerce.number().int().nonnegative().optional(),
  })
  .strict();
export type ListSharedDocumentsQuery = z.infer<
  typeof listSharedDocumentsQuerySchema
>;
