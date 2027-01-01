import { describe, expect, it } from "vitest";

import { AppError } from "../../../errors/app-error.js";
import { parseBulkCohortImportCsv } from "../../../modules/coordinator/cohort-student-import.csv.js";
import { bulkImportCohortStudentsQuerySchema } from "../../../modules/coordinator/schemas/cohort-students.schemas.js";

const HEADER = "full_name,email,matriculation_number,is_under_18";

function csv(...rows: string[]): string {
  return [HEADER, ...rows].join("\n");
}

describe("bulk cohort CSV decoding (F-19 Step 2)", () => {
  it("parses rows with boolean variants and optional guardian columns", () => {
    const parsed = parseBulkCohortImportCsv(
      [
        `${HEADER},guardian_name,guardian_email,guardian_consent_status`,
        "Adaeze Okafor,adaeze@example.edu,CSC/001,false,,,",
        "Young One,young@example.edu,CSC/002,YES,Mama Young,mama@example.edu,pending_verification",
      ].join("\n"),
    );
    expect(parsed.totalRows).toBe(2);
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows.map((entry) => entry.line)).toEqual([2, 3]);
    expect(parsed.rows[0]?.row.is_under_18).toBe(false);
    expect(parsed.rows[0]?.row.guardian_name).toBeNull();
    expect(parsed.rows[1]?.row.is_under_18).toBe(true);
    expect(parsed.rows[1]?.row.guardian_consent_status).toBe("PENDING_VERIFICATION");
  });

  it("accepts columns in any order, BOM and CRLF", () => {
    const parsed = parseBulkCohortImportCsv(
      "\uFEFFemail,matriculation_number,is_under_18,full_name\r\nadaeze@example.edu,CSC/001,0,Adaeze Okafor\r\n",
    );
    expect(parsed.errors).toEqual([]);
    expect(parsed.rows[0]?.row.full_name).toBe("Adaeze Okafor");
  });

  it("rejects scope columns explicitly (BR-03) and department/roles columns", () => {
    for (const column of [
      "programme_code",
      "academic_session_id",
      "institution_id",
      "department_code",
      "initial_roles",
    ]) {
      expect(() =>
        parseBulkCohortImportCsv(
          `${HEADER},${column}\nAdaeze Okafor,adaeze@example.edu,CSC/001,false,X`,
        ),
      ).toThrow(AppError);
    }
  });

  it("rejects missing, duplicate and unknown headers at file level", () => {
    expect(() =>
      parseBulkCohortImportCsv("full_name,email\nAdaeze,adaeze@example.edu"),
    ).toThrow(/missing required column/);
    expect(() =>
      parseBulkCohortImportCsv(`${HEADER},email\nA,a@example.edu,M/1,false,b@example.edu`),
    ).toThrow(/more than once/);
    expect(() =>
      parseBulkCohortImportCsv(`${HEADER},nickname\nA,a@example.edu,M/1,false,ada`),
    ).toThrow(/unsupported column/);
    expect(() => parseBulkCohortImportCsv(HEADER)).toThrow(/no student rows/);
    expect(() => parseBulkCohortImportCsv("  \n")).toThrow(/empty/);
  });

  it("reports row shape errors without echoing cell values", () => {
    const parsed = parseBulkCohortImportCsv(
      csv(
        "Adaeze Okafor,not-an-email,CSC/001,maybe",
        "Tunde Bello,tunde@example.edu,CSC/002,false",
        "Short Row,short@example.edu",
      ),
    );
    expect(parsed.totalRows).toBe(3);
    expect(parsed.rows).toHaveLength(1);
    const fields = parsed.errors.map((error) => `${String(error.row)}:${error.field}`);
    expect(fields).toContain("2:is_under_18");
    expect(fields).toContain("4:row");
    expect(JSON.stringify(parsed.errors)).not.toContain("not-an-email");
    expect(JSON.stringify(parsed.errors)).not.toContain("maybe");
  });

  it("rejects files over the 1,000-row cap", () => {
    const rows = Array.from(
      { length: 1001 },
      (_, index) =>
        `Student ${String(index)},student${String(index)}@example.edu,CSC/${String(index)},false`,
    );
    expect(() => parseBulkCohortImportCsv(csv(...rows))).toThrow(/1000 rows/);
  });

  it("dry_run query mirrors the F-13 flag", () => {
    expect(bulkImportCohortStudentsQuerySchema.parse({}).dry_run).toBe(false);
    expect(
      bulkImportCohortStudentsQuerySchema.parse({ dry_run: "true" }).dry_run,
    ).toBe(true);
    expect(() =>
      bulkImportCohortStudentsQuerySchema.parse({ dry_run: "yes" }),
    ).toThrow();
  });
});
