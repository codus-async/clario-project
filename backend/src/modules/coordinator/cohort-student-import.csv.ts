import {
  BULK_COHORT_IMPORT_MAX_ROWS,
  BULK_COHORT_IMPORT_OPTIONAL_COLUMNS,
  BULK_COHORT_IMPORT_REQUIRED_COLUMNS,
  GuardianConsentStatus,
  type BulkUserImportRowError,
} from "@clario/shared-contracts";

import {
  CSV_BOOLEAN_CELLS,
  csvEmptyToNull,
  csvFileError,
  csvRowError,
  decodeCsvRecords,
  validateCsvHeaders,
} from "../../infrastructure/csv-import/csv-decode.js";
import {
  bulkImportCohortStudentRowSchema,
  type BulkImportCohortStudentRow,
} from "./schemas/cohort-students.schemas.js";

/**
 * F-19 bulk cohort CSV decoding (Slice 4 Step 2). Pure and synchronous:
 * turns the uploaded text into shape-validated rows plus per-row errors, or
 * throws an RFC 9457 `AppError` for file-level failures (empty file, bad
 * headers, malformed CSV, too many rows) where a per-row report is
 * meaningless. Decoding/header mechanics are shared with the F-13 import
 * (`infrastructure/csv-import/`); this file owns only the cohort column
 * contract: `full_name`, `email`, `matriculation_number`, `is_under_18`
 * plus optional guardian fields. Programme/session/tenant columns are
 * rejected explicitly — scope comes from the coordinator's appointment
 * (BR-03, AC-F19-03), exactly as the single-registration boundary rejects
 * them.
 *
 * Error messages never echo submitted cell values, so the report can be
 * rendered/downloaded without spreadsheet formula-injection risk, and no
 * CSV content reaches logs or audit beyond row counts.
 */

export interface ParsedBulkCohortImportRow {
  /** Physical CSV line number the record starts on (header is line 1). */
  line: number;
  row: BulkImportCohortStudentRow;
}

export interface ParsedBulkCohortImportFile {
  totalRows: number;
  rows: ParsedBulkCohortImportRow[];
  errors: BulkUserImportRowError[];
}

const SCOPE_COLUMN_MESSAGE =
  "Programme, session and institution are not imported: the cohort is the coordinator's appointed programme and academic session. Remove the scope column(s).";

/**
 * Decodes and shape-validates the whole file. Rows that fail shape checks
 * are excluded from `rows` and reported in `errors`; the service still runs
 * duplicate/existence/capacity checks over the surviving rows so one preview
 * surfaces every problem, then rejects the batch atomically if any error
 * exists.
 */
export function parseBulkCohortImportCsv(
  csvText: string,
): ParsedBulkCohortImportFile {
  if (csvText.trim().length === 0) {
    throw csvFileError("file", "The uploaded CSV file is empty.");
  }
  const records = decodeCsvRecords(csvText);
  const headerRecord = records[0];
  if (headerRecord === undefined) {
    throw csvFileError("file", "The uploaded CSV file is empty.");
  }
  const headers = validateCsvHeaders(headerRecord.cells, {
    requiredColumns: BULK_COHORT_IMPORT_REQUIRED_COLUMNS,
    optionalColumns: BULK_COHORT_IMPORT_OPTIONAL_COLUMNS,
    rejectedColumns: {
      programme_code: SCOPE_COLUMN_MESSAGE,
      program_code: SCOPE_COLUMN_MESSAGE,
      programme_id: SCOPE_COLUMN_MESSAGE,
      academic_session_id: SCOPE_COLUMN_MESSAGE,
      session_label: SCOPE_COLUMN_MESSAGE,
      institution_id: SCOPE_COLUMN_MESSAGE,
      department_code:
        "Department is not imported: new students are affiliated to the programme's department. Remove the department_code column.",
      initial_roles:
        "Roles are not imported: cohort rows always register STUDENT users. Remove the initial_roles column.",
    },
  });
  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw csvFileError(
      "file",
      "The CSV contains a header row but no student rows.",
    );
  }
  if (dataRecords.length > BULK_COHORT_IMPORT_MAX_ROWS) {
    throw csvFileError(
      "file",
      `The CSV contains ${String(dataRecords.length)} student rows; at most ${String(BULK_COHORT_IMPORT_MAX_ROWS)} rows may be imported at once. Split the file and import in batches.`,
    );
  }

  const rows: ParsedBulkCohortImportRow[] = [];
  const errors: BulkUserImportRowError[] = [];

  for (const record of dataRecords) {
    const { line, cells } = record;
    if (cells.length !== headers.length) {
      errors.push(
        csvRowError(
          line,
          "row",
          "COLUMN_COUNT_MISMATCH",
          `Row has ${String(cells.length)} column(s); the header defines ${String(headers.length)}. Check for unquoted commas.`,
        ),
      );
      continue;
    }
    const cellByHeader = new Map(
      headers.map((header, index) => [header, cells[index] ?? ""]),
    );
    const cell = (name: string): string => cellByHeader.get(name) ?? "";

    const rowErrors: BulkUserImportRowError[] = [];
    const under18Cell = cell("is_under_18").trim().toLowerCase();
    const isUnder18 = CSV_BOOLEAN_CELLS.get(under18Cell);
    if (isUnder18 === undefined) {
      rowErrors.push(
        csvRowError(
          line,
          "is_under_18",
          "INVALID_BOOLEAN",
          "is_under_18 must be one of true, false, yes, no, 1 or 0.",
        ),
      );
    }

    const consentCell = csvEmptyToNull(cell("guardian_consent_status"));
    let guardianConsentStatus: GuardianConsentStatus | undefined;
    if (consentCell !== null) {
      const parsed = Object.values(GuardianConsentStatus).find(
        (value) => value === consentCell.toUpperCase(),
      );
      if (parsed === undefined) {
        rowErrors.push(
          csvRowError(
            line,
            "guardian_consent_status",
            "INVALID_FORMAT",
            `guardian_consent_status must be one of ${Object.values(GuardianConsentStatus).join(", ")}.`,
          ),
        );
      } else {
        guardianConsentStatus = parsed;
      }
    }

    if (rowErrors.length > 0 || isUnder18 === undefined) {
      errors.push(...rowErrors);
      continue;
    }

    const candidate = {
      full_name: cell("full_name"),
      email: cell("email"),
      matriculation_number: cell("matriculation_number"),
      is_under_18: isUnder18,
      guardian_name: csvEmptyToNull(cell("guardian_name")),
      guardian_email: csvEmptyToNull(cell("guardian_email")),
      ...(guardianConsentStatus !== undefined
        ? { guardian_consent_status: guardianConsentStatus }
        : {}),
    };
    const parsedRow = bulkImportCohortStudentRowSchema.safeParse(candidate);
    if (!parsedRow.success) {
      for (const issue of parsedRow.error.issues) {
        const field = issue.path.map(String).join(".") || "row";
        errors.push(csvRowError(line, field, "INVALID_FORMAT", issue.message));
      }
      continue;
    }
    rows.push({ line, row: parsedRow.data });
  }

  return { totalRows: dataRecords.length, rows, errors };
}
