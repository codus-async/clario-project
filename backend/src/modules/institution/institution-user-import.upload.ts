import { BULK_USER_IMPORT_MAX_FILE_BYTES } from "@clario/shared-contracts";
import type { RequestHandler } from "express";
import multer from "multer";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";

/**
 * Multipart boundary for the F-13 bulk CSV import (FR-038) — the first
 * file-upload surface in the API. The file is held in memory only (never
 * written to disk or document storage; that is F-76), capped at
 * `BULK_USER_IMPORT_MAX_FILE_BYTES`, and the body may carry exactly one part:
 * the `file` field. Dry-run travels in the query string, so no text fields
 * are accepted at all.
 *
 * Client-declared filename/content-type are checked against an allowlist but
 * never trusted: the controller additionally requires a `.csv` extension and
 * strict UTF-8 content, and the CSV parser validates the actual bytes.
 */

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: BULK_USER_IMPORT_MAX_FILE_BYTES,
    files: 1,
    fields: 0,
    parts: 1,
    fieldNameSize: 100,
    headerPairs: 20,
  },
});

function uploadError(message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field: "file", message },
  ]);
}

export const bulkImportUploadMiddleware: RequestHandler = (req, res, next) => {
  const contentType = req.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
    next(
      uploadError(
        "Bulk import expects a multipart/form-data upload with a single 'file' part containing the CSV.",
      ),
    );
    return;
  }
  upload.single("file")(req, res, (error: unknown) => {
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        next(
          new AppError(
            ERROR_CODES.PAYLOAD_TOO_LARGE,
            `The CSV file exceeds the ${String(BULK_USER_IMPORT_MAX_FILE_BYTES / (1024 * 1024))} MiB upload limit. Split the file and import in batches.`,
          ),
        );
        return;
      }
      if (error.code === "LIMIT_UNEXPECTED_FILE") {
        next(
          uploadError(
            "Upload exactly one file in the 'file' field; no other file or form fields are accepted.",
          ),
        );
        return;
      }
      next(uploadError("The multipart upload could not be read."));
      return;
    }
    if (error !== undefined && error !== null) {
      next(uploadError("The multipart upload could not be read."));
      return;
    }
    next();
  });
};

/** Content types browsers/Excel legitimately send for `.csv` files. */
const CSV_CONTENT_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/plain",
  "application/vnd.ms-excel",
]);

/**
 * Validates the uploaded part and decodes it as strict UTF-8 text. Throws
 * RFC 9457 validation errors; returns the CSV text for the service.
 */
export function readBulkImportCsvText(file: Express.Multer.File | undefined): string {
  if (file === undefined) {
    throw uploadError(
      "A CSV file is required in the 'file' field of the multipart upload.",
    );
  }
  if (!file.originalname.toLowerCase().endsWith(".csv")) {
    throw uploadError("The uploaded file must be a .csv file.");
  }
  const contentType = file.mimetype.toLowerCase().split(";")[0]?.trim() ?? "";
  if (!CSV_CONTENT_TYPES.has(contentType)) {
    throw uploadError("The uploaded file must be a CSV file (text/csv).");
  }
  if (file.size === 0) {
    throw uploadError("The uploaded CSV file is empty.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.buffer);
  } catch {
    throw uploadError("The uploaded CSV file must be UTF-8 encoded text.");
  }
  if (text.includes("\0")) {
    throw uploadError("The uploaded file does not contain CSV text.");
  }
  return text;
}
