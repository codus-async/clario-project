import { describe, expect, it } from "vitest";

import { parseBulkImportCsv } from "../../../modules/institution/institution-user-import.csv.js";
import { bulkImportUsersQuerySchema } from "../../../modules/institution/schemas/institution-users.schemas.js";

const HEADER =
  "full_name,email,institutional_id,department_code,initial_roles,is_under_18";

function csv(...rows: string[]): string {
  return [HEADER, ...rows].join("\n");
}

describe("bulk import CSV decoding (FR-038)", () => {
  it("parses rows with pipe-separated roles and boolean variants", () => {
    const parsed = parseBulkImportCsv(
      csv(
        "Adaeze Okafor,adaeze@example.edu,STU/001,CSC,STUDENT,false",
        "Tunde Bello,tunde@example.edu,STF/002,csc,PROJECT_SUPERVISOR|PROJECT_EXAMINER,No",
        "Young One,young@example.edu,STU/003,,STUDENT,YES",
      ),
    );
    expect(parsed.totalRows).toBe(3);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows.map((entry) => entry.line)).toEqual([2, 3, 4]);
    expect(parsed.rows[1]?.row.initial_roles).toEqual([
      "PROJECT_SUPERVISOR",
      "PROJECT_EXAMINER",
    ]);
    expect(parsed.rows[2]?.row.department_code).toBeNull();
    expect(parsed.rows[2]?.row.is_under_18).toBe(true);
  });

  it("handles BOM, CRLF, quoted commas/newlines and blank lines with physical line numbers", () => {
    const text =
      "\uFEFF" +
      HEADER +
      "\r\n" +
      '"Okafor, Adaeze",adaeze@example.edu,STU/001,CSC,STUDENT,false\r\n' +
      "\r\n" +
      '"Multi\nLine Name",multi@example.edu,STU/002,CSC,STUDENT,false\r\n' +
      "Bad Email,not-an-email,STU/003,CSC,STUDENT,false\r\n";
    const parsed = parseBulkImportCsv(text);
    expect(parsed.totalRows).toBe(3);
    expect(parsed.rows.map((entry) => entry.line)).toEqual([2, 4]);
    expect(parsed.rows[0]?.row.full_name).toBe("Okafor, Adaeze");
    expect(parsed.errors).toEqual([
      expect.objectContaining({ row: 6, field: "email" }),
    ]);
  });

  it("accepts optional guardian columns in any column order", () => {
    const parsed = parseBulkImportCsv(
      [
        "email,full_name,is_under_18,initial_roles,department_code,institutional_id,guardian_name,guardian_email,guardian_consent_status",
        "young@example.edu,Young One,true,STUDENT,CSC,STU/001,Mama One,mama@example.edu,verified",
      ].join("\n"),
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows[0]?.row.guardian_name).toBe("Mama One");
    expect(parsed.rows[0]?.row.guardian_consent_status).toBe("VERIFIED");
  });

  it("rejects a programme_code column explicitly instead of ignoring it", () => {
    expect(() =>
      parseBulkImportCsv(
        csv("Adaeze,adaeze@example.edu,STU/001,CSC,STUDENT,false").replace(
          "department_code",
          "programme_code",
        ),
      ),
    ).toThrow(/department_code only/);
  });

  it("rejects unknown, missing and duplicate headers at file level", () => {
    expect(() =>
      parseBulkImportCsv(
        [HEADER + ",nickname", "Adaeze,a@example.edu,STU/001,CSC,STUDENT,false,ada"].join("\n"),
      ),
    ).toThrow(/unsupported column/);
    expect(() =>
      parseBulkImportCsv(
        ["full_name,email", "Adaeze,a@example.edu"].join("\n"),
      ),
    ).toThrow(/missing required column/);
    expect(() =>
      parseBulkImportCsv(
        [HEADER + ",email", "Adaeze,a@example.edu,STU/001,CSC,STUDENT,false,a@example.edu"].join("\n"),
      ),
    ).toThrow(/more than once/);
  });

  it("rejects empty files, header-only files and malformed CSV", () => {
    expect(() => parseBulkImportCsv("")).toThrow(/empty/);
    expect(() => parseBulkImportCsv(HEADER)).toThrow(/no user rows/);
    expect(() =>
      parseBulkImportCsv(csv('"unclosed,a@example.edu,STU/001,CSC,STUDENT,false')),
    ).toThrow(/not well-formed CSV/);
  });

  it("rejects more than 1,000 data rows at file level", () => {
    const rows = Array.from({ length: 1001 }, (_, index) =>
      `User ${String(index)},user${String(index)}@example.edu,STU/${String(index)},CSC,STUDENT,false`,
    );
    expect(() => parseBulkImportCsv(csv(...rows))).toThrow(/at most 1000 rows/);
  });

  it("reports per-row shape errors without echoing cell values", () => {
    const parsed = parseBulkImportCsv(
      csv(
        "=2+5+cmd|' /C calc'!A0,evil@example.edu,STU/001,CSC,STUDENT,maybe",
        "Platform Person,pp@example.edu,STF/009,CSC,PLATFORM_ADMIN,false",
        "Mixed Roles,mixed@example.edu,STF/010,CSC,STUDENT|PROJECT_EXAMINER,false",
        "Short Row,short@example.edu,STU/011,CSC,STUDENT",
      ),
    );
    expect(parsed.rows).toEqual([]);
    const codes = parsed.errors.map((error) => `${String(error.row)}:${error.code}`);
    expect(codes).toContain("2:INVALID_BOOLEAN");
    expect(codes).toContain("3:INVALID_ROLE");
    expect(codes).toContain("4:ROLE_INCOMPATIBLE");
    expect(codes).toContain("5:COLUMN_COUNT_MISMATCH");
    // Formula-injection safety: no submitted value reaches the report.
    expect(JSON.stringify(parsed.errors)).not.toContain("calc");
    expect(JSON.stringify(parsed.errors)).not.toContain("evil@example.edu");
  });
});

describe("bulk import query schema", () => {
  it("defaults dry_run to false and parses true", () => {
    expect(bulkImportUsersQuerySchema.parse({})).toEqual({ dry_run: false });
    expect(bulkImportUsersQuerySchema.parse({ dry_run: "true" })).toEqual({
      dry_run: true,
    });
    expect(() => bulkImportUsersQuerySchema.parse({ dry_run: "yes" })).toThrow();
    expect(() =>
      bulkImportUsersQuerySchema.parse({ institution_id: "x" }),
    ).toThrow();
  });
});
