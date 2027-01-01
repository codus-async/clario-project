import {
  BULK_USER_IMPORT_MAX_ROWS,
  BULK_USER_IMPORT_OPTIONAL_COLUMNS,
  BULK_USER_IMPORT_REQUIRED_COLUMNS,
  GuardianConsentStatus,
  institutionalRoleCodeSchema,
  type BulkUserImportRowError,
  type InstitutionalRoleCode,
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
  bulkImportUserRowSchema,
  type BulkImportUserRow,
} from "./schemas/institution-users.schemas.js";

/**
 * F-13 bulk-import CSV decoding (FR-038). Pure and synchronous: turns the
 * uploaded text into shape-validated rows plus per-row errors, or throws an
 * RFC 9457 `AppError` for file-level failures (empty file, bad headers,
 * malformed CSV, too many rows) where a per-row report is meaningless.
 * Decoding/header mechanics are shared with the F-19 cohort import
 * (`infrastructure/csv-import/`); this file owns only the F-13 column
 * contract.
 *
 * Security posture for the first upload surface: the caller has already
 * enforced the byte cap, `.csv` extension, content-type allowlist and strict
 * UTF-8 decoding. Error messages never echo submitted cell values, so the
 * report can be rendered/downloaded without spreadsheet formula-injection
 * risk, and no CSV content reaches logs or audit beyond row counts.
 */

export interface ParsedBulkImportRow {
  /** Physical CSV line number the record starts on (header is line 1). */
  line: number;
  row: BulkImportUserRow;
}

export interface ParsedBulkImportFile {
  totalRows: number;
  rows: ParsedBulkImportRow[];
  errors: BulkUserImportRowError[];
}

const fileError = csvFileError;
const rowError = csvRowError;
const BOOLEAN_CELLS = CSV_BOOLEAN_CELLS;
const emptyToNull = csvEmptyToNull;

function parseRolesCell(
  cell: string,
  line: number,
  errors: BulkUserImportRowError[],
): InstitutionalRoleCode[] | null {
  const parts = cell
    .split("|")
    .map((part) => part.trim().toUpperCase())
    .filter((part) => part.length > 0);
  if (parts.length === 0) {
    errors.push(
      rowError(
        line,
        "initial_roles",
        "REQUIRED",
        "initial_roles is required (pipe-separated role codes, e.g. STUDENT or PROJECT_SUPERVISOR|PROJECT_EXAMINER).",
      ),
    );
    return null;
  }
  const roles: InstitutionalRoleCode[] = [];
  for (const part of parts) {
    const parsed = institutionalRoleCodeSchema.safeParse(part);
    if (!parsed.success) {
      errors.push(
        rowError(
          line,
          "initial_roles",
          "INVALID_ROLE",
          "initial_roles contains an unsupported role code. Allowed: INSTITUTIONAL_ADMIN, PROJECT_COORDINATOR, PROJECT_SUPERVISOR, PROJECT_EXAMINER, STUDENT.",
        ),
      );
      return null;
    }
    roles.push(parsed.data);
  }
  return roles;
}

/**
 * Decodes and shape-validates the whole file. Rows that fail shape checks
 * are excluded from `rows` and reported in `errors`; the service still runs
 * duplicate/existence/capacity checks over the surviving rows so one preview
 * surfaces every problem, then rejects the batch atomically if any error
 * exists.
 */
export function parseBulkImportCsv(csvText: string): ParsedBulkImportFile {
  if (csvText.trim().length === 0) {
    throw fileError("file", "The uploaded CSV file is empty.");
  }
  const records = decodeCsvRecords(csvText);
  const headerRecord = records[0];
  if (headerRecord === undefined) {
    throw fileError("file", "The uploaded CSV file is empty.");
  }
  const headers = validateCsvHeaders(headerRecord.cells, {
    requiredColumns: BULK_USER_IMPORT_REQUIRED_COLUMNS,
    optionalColumns: BULK_USER_IMPORT_OPTIONAL_COLUMNS,
    rejectedColumns: {
      programme_code:
        "Programme affiliation is not imported: users are affiliated by department_code only, and programme membership is set by cohort registration. Remove the programme column.",
      program_code:
        "Programme affiliation is not imported: users are affiliated by department_code only, and programme membership is set by cohort registration. Remove the programme column.",
    },
  });
  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw fileError(
      "file",
      "The CSV contains a header row but no user rows.",
    );
  }
  if (dataRecords.length > BULK_USER_IMPORT_MAX_ROWS) {
    throw fileError(
      "file",
      `The CSV contains ${String(dataRecords.length)} user rows; at most ${String(BULK_USER_IMPORT_MAX_ROWS)} rows may be imported at once. Split the file and import in batches.`,
    );
  }

  const rows: ParsedBulkImportRow[] = [];
  const errors: BulkUserImportRowError[] = [];

  for (const record of dataRecords) {
    const { line, cells } = record;
    if (cells.length !== headers.length) {
      errors.push(
        rowError(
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
    const roles = parseRolesCell(cell("initial_roles"), line, rowErrors);

    const under18Cell = cell("is_under_18").trim().toLowerCase();
    const isUnder18 = BOOLEAN_CELLS.get(under18Cell);
    if (isUnder18 === undefined) {
      rowErrors.push(
        rowError(
          line,
          "is_under_18",
          "INVALID_BOOLEAN",
          "is_under_18 must be one of true, false, yes, no, 1 or 0.",
        ),
      );
    }

    const consentCell = emptyToNull(cell("guardian_consent_status"));
    let guardianConsentStatus: GuardianConsentStatus | undefined;
    if (consentCell !== null) {
      const parsed = Object.values(GuardianConsentStatus).find(
        (value) => value === consentCell.toUpperCase(),
      );
      if (parsed === undefined) {
        rowErrors.push(
          rowError(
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

    if (rowErrors.length > 0 || roles === null || isUnder18 === undefined) {
      errors.push(...rowErrors);
      continue;
    }

    const candidate = {
      full_name: cell("full_name"),
      email: cell("email"),
      institutional_id: cell("institutional_id"),
      department_code: emptyToNull(cell("department_code")),
      initial_roles: roles,
      is_under_18: isUnder18,
      guardian_name: emptyToNull(cell("guardian_name")),
      guardian_email: emptyToNull(cell("guardian_email")),
      ...(guardianConsentStatus !== undefined
        ? { guardian_consent_status: guardianConsentStatus }
        : {}),
    };
    const parsedRow = bulkImportUserRowSchema.safeParse(candidate);
    if (!parsedRow.success) {
      for (const issue of parsedRow.error.issues) {
        const field = issue.path.map(String).join(".") || "row";
        const code =
          field === "initial_roles" ? "ROLE_INCOMPATIBLE" : "INVALID_FORMAT";
        errors.push(rowError(line, field, code, issue.message));
      }
      continue;
    }
    rows.push({ line, row: parsedRow.data });
  }

  return { totalRows: dataRecords.length, rows, errors };
}
