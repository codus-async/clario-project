import type { RequestHandler } from "express";
import multer from "multer";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";
import { csvFileError } from "./csv-decode.js";

/**
 * Generic multipart boundary for bulk CSV imports (F-13 users, F-19 cohort;
 * Slice 4 Step 2 extraction — one boundary, per-import byte caps). The file
 * is held in memory only (never written to disk or document storage; that
 * is F-76) and the body may carry exactly one part: the `file` field.
 * Dry-run travels in the query string, so no text fields are accepted.
 *
 * Client-declared filename/content-type are checked against an allowlist
 * but never trusted: the reader additionally requires a `.csv` extension
 * and strict UTF-8 content, and the CSV parser validates the actual bytes.
 */
export function createCsvUploadMiddleware(
  maxFileBytes: number,
): RequestHandler {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileBytes,
      files: 1,
      fields: 0,
      parts: 1,
      fieldNameSize: 100,
      headerPairs: 20,
    },
  });

  return (req, res, next) => {
    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      next(
        csvFileError(
          "file",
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
              `The CSV file exceeds the ${String(maxFileBytes / (1024 * 1024))} MiB upload limit. Split the file and import in batches.`,
            ),
          );
          return;
        }
        if (error.code === "LIMIT_UNEXPECTED_FILE") {
          next(
            csvFileError(
              "file",
              "Upload exactly one file in the 'file' field; no other file or form fields are accepted.",
            ),
          );
          return;
        }
        next(csvFileError("file", "The multipart upload could not be read."));
        return;
      }
      if (error !== undefined && error !== null) {
        next(csvFileError("file", "The multipart upload could not be read."));
        return;
      }
      next();
    });
  };
}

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
export function readCsvUploadText(
  file: Express.Multer.File | undefined,
): string {
  if (file === undefined) {
    throw csvFileError(
      "file",
      "A CSV file is required in the 'file' field of the multipart upload.",
    );
  }
  if (!file.originalname.toLowerCase().endsWith(".csv")) {
    throw csvFileError("file", "The uploaded file must be a .csv file.");
  }
  const contentType = file.mimetype.toLowerCase().split(";")[0]?.trim() ?? "";
  if (!CSV_CONTENT_TYPES.has(contentType)) {
    throw csvFileError("file", "The uploaded file must be a CSV file (text/csv).");
  }
  if (file.size === 0) {
    throw csvFileError("file", "The uploaded CSV file is empty.");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.buffer);
  } catch {
    throw csvFileError(
      "file",
      "The uploaded CSV file must be UTF-8 encoded text.",
    );
  }
  if (text.includes("\0")) {
    throw csvFileError("file", "The uploaded file does not contain CSV text.");
  }
  return text;
}
