import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import path from "node:path";

import {
  ALLOWED_FILE_EXTENSIONS,
  MAX_UPLOAD_FILE_SIZE_BYTES,
  type AllowedFileExtension,
  type AllowedMimeType,
} from "@clario/shared-contracts";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";

/**
 * Upload validation pipeline (FR-103/FR-263, AC-F32-02, Slice 5 Step 0),
 * shared by formal submissions (F-32), feedback attachments (F-34),
 * shared group documents (F-37) and extension evidence (F-42).
 *
 * The client-declared filename/content-type are never trusted: the
 * extension must be on the platform allow-list (further narrowed per
 * milestone by callers), the bytes must match that extension by
 * magic-byte inspection — a renamed executable fails — and SHA-256 is
 * computed over the same file the scanner and storage adapter read.
 */

export const EXTENSION_MIME_TYPES: Record<
  AllowedFileExtension,
  AllowedMimeType
> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

export interface ValidatedUploadFile {
  sanitizedFileName: string;
  validatedExtension: AllowedFileExtension;
  validatedMimeType: AllowedMimeType;
  fileSizeBytes: number;
  sha256Checksum: string;
}

function unsupportedExtension(): AppError {
  return new AppError(
    ERROR_CODES.UNSUPPORTED_FILE_EXTENSION,
    `Only ${ALLOWED_FILE_EXTENSIONS.join(", ")} files are accepted.`,
    [{ field: "file", message: "Unsupported file extension." }],
  );
}

function magicMismatch(): AppError {
  return new AppError(
    ERROR_CODES.FILE_MAGIC_BYTE_MISMATCH,
    "The file content does not match its extension; the upload was rejected.",
    [{ field: "file", message: "File content does not match its type." }],
  );
}

/**
 * Sanitises a user filename for storage/display: basename only, no path
 * separators, control or shell/header-hostile characters, bounded to
 * the 255-char column. The sanitized name is metadata only — object
 * keys never contain it.
 */
export function sanitizeFileName(originalName: string): string {
  const base = path.basename(originalName.replace(/\\/g, "/"));
  const cleaned = base
    .replace(/[^\p{L}\p{N}._ -]+/gu, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim();
  const fallback = cleaned.length > 0 ? cleaned : "document";
  return fallback.slice(0, 255);
}

export function extensionOf(fileName: string): string {
  const dot = fileName.lastIndexOf(".");
  return dot === -1 ? "" : fileName.slice(dot + 1).toLowerCase();
}

const PDF_MAGIC = Buffer.from("%PDF-", "ascii");
const OLE2_MAGIC = Buffer.from([
  0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1,
]);
const ZIP_LOCAL_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

function startsWith(buffer: Buffer, magic: Buffer): boolean {
  return (
    buffer.length >= magic.length &&
    buffer.subarray(0, magic.length).equals(magic)
  );
}

/**
 * Lists entry names from a ZIP central directory (docx/pptx are ZIP
 * containers): a real Office Open XML file carries
 * `[Content_Types].xml` plus `word/` (docx) or `ppt/` (pptx) parts —
 * a renamed plain ZIP or executable does not.
 */
async function zipEntryNames(
  filePath: string,
  fileSize: number,
): Promise<string[] | null> {
  const tailLength = Math.min(fileSize, 65_557);
  const handle = await open(filePath, "r");
  try {
    const tail = Buffer.alloc(tailLength);
    await handle.read(tail, 0, tailLength, fileSize - tailLength);
    // End Of Central Directory record: signature 0x06054b50, searched
    // backwards so a comment cannot hide the real record.
    let eocdOffset = -1;
    for (let i = tailLength - 22; i >= 0; i -= 1) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset === -1) {
      return null;
    }
    const entryCount = tail.readUInt16LE(eocdOffset + 10);
    const centralSize = tail.readUInt32LE(eocdOffset + 12);
    const centralOffset = tail.readUInt32LE(eocdOffset + 16);
    if (
      centralSize > 10 * 1024 * 1024 ||
      centralOffset + centralSize > fileSize
    ) {
      return null;
    }
    const central = Buffer.alloc(centralSize);
    await handle.read(central, 0, centralSize, centralOffset);
    const names: string[] = [];
    let cursor = 0;
    for (let entry = 0; entry < entryCount; entry += 1) {
      if (
        cursor + 46 > central.length ||
        central.readUInt32LE(cursor) !== 0x02014b50
      ) {
        return null;
      }
      const nameLength = central.readUInt16LE(cursor + 28);
      const extraLength = central.readUInt16LE(cursor + 30);
      const commentLength = central.readUInt16LE(cursor + 32);
      names.push(
        central
          .subarray(cursor + 46, cursor + 46 + nameLength)
          .toString("utf8"),
      );
      cursor += 46 + nameLength + extraLength + commentLength;
    }
    return names;
  } finally {
    await handle.close();
  }
}

async function assertMagicBytes(
  filePath: string,
  extension: AllowedFileExtension,
  fileSize: number,
): Promise<void> {
  const handle = await open(filePath, "r");
  let head: Buffer;
  try {
    head = Buffer.alloc(8);
    const { bytesRead } = await handle.read(head, 0, 8, 0);
    head = head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
  switch (extension) {
    case "pdf":
      if (!startsWith(head, PDF_MAGIC)) {
        throw magicMismatch();
      }
      return;
    case "doc":
    case "ppt":
      if (!startsWith(head, OLE2_MAGIC)) {
        throw magicMismatch();
      }
      return;
    case "docx":
    case "pptx": {
      if (!startsWith(head, ZIP_LOCAL_MAGIC)) {
        throw magicMismatch();
      }
      const names = await zipEntryNames(filePath, fileSize);
      const partPrefix = extension === "docx" ? "word/" : "ppt/";
      if (
        names === null ||
        !names.includes("[Content_Types].xml") ||
        !names.some((name) => name.startsWith(partPrefix))
      ) {
        throw magicMismatch();
      }
      return;
    }
  }
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/**
 * Validates one uploaded temp file end-to-end. `permittedExtensions`
 * narrows the platform allow-list (per-milestone rule, Step 1/3);
 * omitted means the full platform list.
 */
export async function validateUploadFile(input: {
  filePath: string;
  originalName: string;
  permittedExtensions?: readonly AllowedFileExtension[];
}): Promise<ValidatedUploadFile> {
  const sanitizedFileName = sanitizeFileName(input.originalName);
  const extension = extensionOf(sanitizedFileName);
  const permitted =
    input.permittedExtensions ?? ALLOWED_FILE_EXTENSIONS;
  if (
    !(ALLOWED_FILE_EXTENSIONS as readonly string[]).includes(extension) ||
    !(permitted as readonly string[]).includes(extension)
  ) {
    throw unsupportedExtension();
  }
  const validatedExtension = extension as AllowedFileExtension;

  const { size } = await stat(input.filePath);
  if (size === 0) {
    throw new AppError(
      ERROR_CODES.VALIDATION_ERROR,
      "The uploaded file is empty.",
      [{ field: "file", message: "File is empty." }],
    );
  }
  if (size > MAX_UPLOAD_FILE_SIZE_BYTES) {
    throw new AppError(
      ERROR_CODES.PAYLOAD_TOO_LARGE,
      "The file exceeds the 50 MB upload limit.",
    );
  }

  await assertMagicBytes(input.filePath, validatedExtension, size);
  const sha256Checksum = await sha256OfFile(input.filePath);

  return {
    sanitizedFileName,
    validatedExtension,
    validatedMimeType: EXTENSION_MIME_TYPES[validatedExtension],
    fileSizeBytes: size,
    sha256Checksum,
  };
}
