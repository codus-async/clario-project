import type { BulkUserImportRowError } from "@clario/shared-contracts";
import { parse } from "csv-parse/sync";

import { AppError } from "../../errors/app-error.js";
import { ERROR_CODES } from "../../errors/error-codes.js";

/**
 * Shared bulk-CSV decoding helpers for the F-13 user import and the F-19
 * cohort import (Slice 4 Step 2 extraction — one decoder, two column
 * contracts). Pure and synchronous: file-level failures (empty file, bad
 * headers, malformed CSV) throw an RFC 9457 `AppError`; row-level failures
 * are collected as per-row errors by the module parsers.
 *
 * Security posture, identical for both imports: the upload boundary has
 * already enforced the byte cap, `.csv` extension, content-type allowlist
 * and strict UTF-8 decoding. Error messages never echo submitted cell
 * values, so reports can be rendered/downloaded without spreadsheet
 * formula-injection risk, and no CSV content reaches logs or audit beyond
 * row counts.
 */

/** One decoded CSV record with its physical line number (header is line 1). */
export interface CsvRecord {
  line: number;
  cells: string[];
}

/** File-level failure where a per-row report is meaningless. */
export function csvFileError(field: string, message: string): AppError {
  return new AppError(ERROR_CODES.VALIDATION_ERROR, message, [
    { field, message },
  ]);
}

/** One per-row validation error; messages never echo cell values. */
export function csvRowError(
  row: number,
  field: string,
  code: string,
  message: string,
): BulkUserImportRowError {
  return { row, field, code, message };
}

/**
 * Decodes CSV text into records carrying physical line numbers, so blank
 * lines and quoted multi-line cells still report the line a record starts
 * on. Parser errors are replaced — they can quote file content.
 */
export function decodeCsvRecords(csvText: string): CsvRecord[] {
  let parsed: { record: string[]; info: { lines: number; empty_lines: number } }[];
  try {
    parsed = parse(csvText, {
      bom: true,
      columns: false,
      info: true,
      skip_empty_lines: true,
      relax_column_count: true,
      record_delimiter: ["\r\n", "\n", "\r"],
    }) as unknown as typeof parsed;
  } catch {
    throw csvFileError(
      "file",
      "The uploaded file is not well-formed CSV (check quoting and line endings).",
    );
  }

  const records: CsvRecord[] = [];
  let previousLines = 0;
  let previousEmptyLines = 0;
  for (const entry of parsed) {
    const line =
      previousLines + (entry.info.empty_lines - previousEmptyLines) + 1;
    records.push({ line, cells: entry.record });
    previousLines = entry.info.lines;
    previousEmptyLines = entry.info.empty_lines;
  }
  return records;
}

export interface CsvHeaderContract {
  requiredColumns: readonly string[];
  optionalColumns: readonly string[];
  /**
   * Columns rejected with a dedicated explanation rather than the generic
   * unsupported-column error (e.g. scope columns a client must never
   * supply), keyed by lower-cased header name.
   */
  rejectedColumns?: Readonly<Record<string, string>>;
}

/**
 * Validates the header row against a column contract: names are trimmed and
 * lower-cased, may appear in any order, and must be exactly the required
 * columns plus any of the optional ones — no empties, duplicates, unknown
 * or explicitly rejected columns.
 */
export function validateCsvHeaders(
  cells: string[],
  contract: CsvHeaderContract,
): string[] {
  const headers = cells.map((cell) => cell.trim().toLowerCase());
  if (headers.some((header) => header.length === 0)) {
    throw csvFileError(
      "file",
      "The CSV header row contains an empty column name.",
    );
  }
  const seen = new Set<string>();
  for (const header of headers) {
    if (seen.has(header)) {
      throw csvFileError(
        "file",
        `The CSV header row contains the column "${header}" more than once.`,
      );
    }
    seen.add(header);
  }
  for (const [column, message] of Object.entries(
    contract.rejectedColumns ?? {},
  )) {
    if (seen.has(column)) {
      throw csvFileError("file", message);
    }
  }
  const allowed = new Set([
    ...contract.requiredColumns,
    ...contract.optionalColumns,
  ]);
  const unknown = headers.filter((header) => !allowed.has(header));
  if (unknown.length > 0) {
    throw csvFileError(
      "file",
      `The CSV contains unsupported column(s): ${unknown.join(", ")}. Supported columns: ${[...contract.requiredColumns, ...contract.optionalColumns].join(", ")}.`,
    );
  }
  const missing = contract.requiredColumns.filter(
    (column) => !seen.has(column),
  );
  if (missing.length > 0) {
    throw csvFileError(
      "file",
      `The CSV is missing required column(s): ${missing.join(", ")}.`,
    );
  }
  return headers;
}

/** Boolean cell spellings accepted by both bulk contracts. */
export const CSV_BOOLEAN_CELLS = new Map<string, boolean>([
  ["true", true],
  ["yes", true],
  ["1", true],
  ["false", false],
  ["no", false],
  ["0", false],
]);

/** Trims a cell; empty (or absent) optional cells decode as null. */
export function csvEmptyToNull(cell: string | undefined): string | null {
  if (cell === undefined) {
    return null;
  }
  const trimmed = cell.trim();
  return trimmed.length === 0 ? null : trimmed;
}
