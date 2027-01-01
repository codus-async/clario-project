import { BULK_USER_IMPORT_MAX_FILE_BYTES } from "@clario/shared-contracts";
import type { RequestHandler } from "express";

import {
  createCsvUploadMiddleware,
  readCsvUploadText,
} from "../../infrastructure/csv-import/csv-upload.js";

/**
 * Multipart boundary for the F-13 bulk CSV import (FR-038). The generic
 * boundary lives in `infrastructure/csv-import/` (shared with the F-19
 * cohort import since Slice 4 Step 2); this module pins the F-13 byte cap
 * and keeps the established export names.
 */
export const bulkImportUploadMiddleware: RequestHandler =
  createCsvUploadMiddleware(BULK_USER_IMPORT_MAX_FILE_BYTES);

/**
 * Validates the uploaded part and decodes it as strict UTF-8 text. Throws
 * RFC 9457 validation errors; returns the CSV text for the service.
 */
export function readBulkImportCsvText(
  file: Express.Multer.File | undefined,
): string {
  return readCsvUploadText(file);
}
