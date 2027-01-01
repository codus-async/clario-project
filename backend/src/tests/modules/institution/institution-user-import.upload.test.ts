import { BULK_USER_IMPORT_MAX_FILE_BYTES } from "@clario/shared-contracts";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";

import { errorHandler } from "../../../middleware/error-handler.js";
import {
  bulkImportUploadMiddleware,
  readBulkImportCsvText,
} from "../../../modules/institution/institution-user-import.upload.js";

function uploadApp() {
  const app = express();
  app.post("/bulk-import", bulkImportUploadMiddleware, (req, res) => {
    res.status(200).json({ size: req.file?.size ?? null });
  });
  app.use(errorHandler);
  return app;
}

const CSV = "full_name,email\nAdaeze,adaeze@example.edu\n";

describe("bulk import upload boundary (FR-038)", () => {
  it("accepts a single in-memory CSV file part", async () => {
    const response = await request(uploadApp())
      .post("/bulk-import")
      .attach("file", Buffer.from(CSV), {
        filename: "users.csv",
        contentType: "text/csv",
      });
    expect(response.status).toBe(200);
    expect(response.body.size).toBe(Buffer.byteLength(CSV));
  });

  it("rejects an oversized file with 413 PAYLOAD_TOO_LARGE", async () => {
    const response = await request(uploadApp())
      .post("/bulk-import")
      .attach("file", Buffer.alloc(BULK_USER_IMPORT_MAX_FILE_BYTES + 1, "a"), {
        filename: "users.csv",
        contentType: "text/csv",
      });
    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("rejects extra form fields and wrong file field names", async () => {
    const withField = await request(uploadApp())
      .post("/bulk-import")
      .field("dry_run", "true")
      .attach("file", Buffer.from(CSV), {
        filename: "users.csv",
        contentType: "text/csv",
      });
    expect(withField.status).toBe(400);
    expect(withField.body.error.code).toBe("VALIDATION_ERROR");

    const wrongField = await request(uploadApp())
      .post("/bulk-import")
      .attach("upload", Buffer.from(CSV), {
        filename: "users.csv",
        contentType: "text/csv",
      });
    expect(wrongField.status).toBe(400);
  });

  it("rejects non-multipart requests", async () => {
    const response = await request(uploadApp())
      .post("/bulk-import")
      .send({ file: CSV });
    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe("VALIDATION_ERROR");
  });
});

describe("readBulkImportCsvText", () => {
  function fakeFile(overrides: Partial<Express.Multer.File>): Express.Multer.File {
    return {
      fieldname: "file",
      originalname: "users.csv",
      encoding: "7bit",
      mimetype: "text/csv",
      size: Buffer.byteLength(CSV),
      buffer: Buffer.from(CSV),
      destination: "",
      filename: "",
      path: "",
      stream: undefined as never,
      ...overrides,
    };
  }

  it("decodes a valid CSV upload", () => {
    expect(readBulkImportCsvText(fakeFile({}))).toBe(CSV);
  });

  it("requires the file, a .csv name and a CSV content type", () => {
    expect(() => readBulkImportCsvText(undefined)).toThrow(/required/);
    expect(() =>
      readBulkImportCsvText(fakeFile({ originalname: "users.xlsx" })),
    ).toThrow(/\.csv/);
    expect(() =>
      readBulkImportCsvText(fakeFile({ mimetype: "application/pdf" })),
    ).toThrow(/CSV/);
  });

  it("rejects non-UTF-8 and binary content regardless of declared type", () => {
    expect(() =>
      readBulkImportCsvText(
        fakeFile({ buffer: Buffer.from([0xff, 0xfe, 0x61]), size: 3 }),
      ),
    ).toThrow(/UTF-8/);
    expect(() =>
      readBulkImportCsvText(
        fakeFile({ buffer: Buffer.from("a,b\0c"), size: 5 }),
      ),
    ).toThrow(/does not contain CSV/);
  });
});
