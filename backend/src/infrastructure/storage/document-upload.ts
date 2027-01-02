import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { MAX_UPLOAD_FILE_SIZE_BYTES } from "@clario/shared-contracts";
import type { Request, RequestHandler } from "express";
import multer from "multer";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";

/**
 * Streamed multipart boundary for document uploads (F-76, decision 4).
 *
 * Unlike the 2 MiB in-memory CSV boundary, a 50 MB document is streamed
 * to a temp file on disk — the size cap is enforced *while streaming*,
 * never after buffering — and the temp file is what validation,
 * malware scanning and the storage adapter read. Callers own cleanup
 * via {@link removeUploadedTempFile} in a `finally`.
 *
 * Text fields are accepted (submission notes, revision summary, title…)
 * but stay untrusted until the route's Zod body schema validates them;
 * exactly one file part, in the `file` field.
 */
export function createDocumentUploadMiddleware(options?: {
  tempDir?: string;
  maxFileBytes?: number;
  /**
   * Optional-file variant (Step 4 review/discussion): JSON requests
   * pass through untouched, multipart requests may carry zero or one
   * file part. The handler decides whether a file was required.
   */
  optionalFile?: boolean;
}): RequestHandler {
  const maxFileBytes = options?.maxFileBytes ?? MAX_UPLOAD_FILE_SIZE_BYTES;
  const upload = multer({
    storage: multer.diskStorage({
      destination: options?.tempDir ?? os.tmpdir(),
      filename: (_req, _file, callback) => {
        callback(null, `clario-upload-${randomUUID()}`);
      },
    }),
    limits: {
      fileSize: maxFileBytes,
      files: 1,
      fields: 20,
      fieldNameSize: 100,
      fieldSize: 100 * 1024,
      headerPairs: 50,
    },
  });

  return (req, res, next) => {
    const contentType = req.headers["content-type"] ?? "";
    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      if (options?.optionalFile === true) {
        next();
        return;
      }
      next(
        new AppError(
          ERROR_CODES.VALIDATION_ERROR,
          "Document upload expects a multipart/form-data request with a single 'file' part.",
          [{ field: "file", message: "Multipart upload required." }],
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
              "The file exceeds the 50 MB upload limit.",
            ),
          );
          return;
        }
        next(
          new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            "Upload exactly one file in the 'file' field.",
            [{ field: "file", message: "Invalid multipart upload." }],
          ),
        );
        return;
      }
      if (error !== undefined && error !== null) {
        next(
          new AppError(
            ERROR_CODES.VALIDATION_ERROR,
            "The multipart upload could not be read.",
            [{ field: "file", message: "Invalid multipart upload." }],
          ),
        );
        return;
      }
      next();
    });
  };
}

/** The uploaded temp file, or a validation error when absent. */
export function requireUploadedFile(
  req: Request,
): Express.Multer.File & { path: string } {
  if (req.file === undefined) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "A document file is required in the 'file' field of the multipart upload.",
      [{ field: "file", message: "File is required." }],
    );
  }
  return req.file as Express.Multer.File & { path: string };
}

/** Best-effort temp cleanup; never masks the operation's outcome. */
export async function removeUploadedTempFile(
  file: { path?: string } | undefined,
): Promise<void> {
  if (file?.path !== undefined) {
    await rm(path.resolve(file.path), { force: true }).catch(
      () => undefined,
    );
  }
}
