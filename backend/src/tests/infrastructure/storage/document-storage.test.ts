import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  sanitizeFileName,
  validateUploadFile,
} from "../../../infrastructure/storage/file-validation.js";
import { LocalFsStorageAdapter } from "../../../infrastructure/storage/local-fs-storage.js";
import {
  BypassMalwareScanner,
  ClamdMalwareScanner,
  MalwareScannerUnavailableError,
} from "../../../infrastructure/storage/malware-scanner.js";
import { S3StorageAdapter } from "../../../infrastructure/storage/s3-storage.js";
import { buildStorageObjectKey } from "../../../infrastructure/storage/storage.types.js";

/**
 * Slice 5 Step 0 storage enabler units (F-76–F-78): magic-byte
 * validation (AC-F32-02 renamed-executable rejection), filename
 * sanitisation, local driver round-trip + key containment, clamd
 * INSTREAM protocol against a fake daemon, and S3 SigV4 request shape
 * against a fake fetch. Real S3/ClamAV are deployment checks.
 */

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "clario-storage-test-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function writeFixture(name: string, bytes: Buffer): Promise<string> {
  const filePath = path.join(dir, name);
  await writeFile(filePath, bytes);
  return filePath;
}

/** Minimal stored (uncompressed) ZIP with the given entry names. */
function zipFixture(entryNames: string[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const name of entryNames) {
    const nameBytes = Buffer.from(name, "utf8");
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += 30 + nameBytes.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entryNames.length, 8);
  eocd.writeUInt16LE(entryNames.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

const PDF_BYTES = Buffer.from("%PDF-1.7\n%fake-pdf-body\n", "ascii");
const OLE2_BYTES = Buffer.concat([
  Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
  Buffer.from("ole2-body"),
]);
const EXE_BYTES = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);

describe("validateUploadFile (FR-103/FR-263, AC-F32-02)", () => {
  it("accepts a real PDF and computes SHA-256", async () => {
    const filePath = await writeFixture("chapter.pdf", PDF_BYTES);
    const validated = await validateUploadFile({
      filePath,
      originalName: "Chapter One.pdf",
    });
    expect(validated.validatedExtension).toBe("pdf");
    expect(validated.validatedMimeType).toBe("application/pdf");
    expect(validated.fileSizeBytes).toBe(PDF_BYTES.length);
    expect(validated.sha256Checksum).toBe(
      createHash("sha256").update(PDF_BYTES).digest("hex"),
    );
  });

  it("rejects a renamed executable as .pdf by magic bytes", async () => {
    const filePath = await writeFixture("evil.pdf", EXE_BYTES);
    await expect(
      validateUploadFile({ filePath, originalName: "evil.pdf" }),
    ).rejects.toMatchObject({ code: "FILE_MAGIC_BYTE_MISMATCH" });
  });

  it("accepts OLE2 .doc and rejects PDF bytes named .doc", async () => {
    const docPath = await writeFixture("report.doc", OLE2_BYTES);
    await expect(
      validateUploadFile({ filePath: docPath, originalName: "report.doc" }),
    ).resolves.toMatchObject({ validatedExtension: "doc" });
    const fakePath = await writeFixture("fake.doc", PDF_BYTES);
    await expect(
      validateUploadFile({ filePath: fakePath, originalName: "fake.doc" }),
    ).rejects.toMatchObject({ code: "FILE_MAGIC_BYTE_MISMATCH" });
  });

  it("accepts docx/pptx containers and rejects plain ZIPs", async () => {
    const docxPath = await writeFixture(
      "report.docx",
      zipFixture(["[Content_Types].xml", "word/document.xml"]),
    );
    await expect(
      validateUploadFile({ filePath: docxPath, originalName: "report.docx" }),
    ).resolves.toMatchObject({ validatedExtension: "docx" });

    const pptxPath = await writeFixture(
      "slides.pptx",
      zipFixture(["[Content_Types].xml", "ppt/presentation.xml"]),
    );
    await expect(
      validateUploadFile({ filePath: pptxPath, originalName: "slides.pptx" }),
    ).resolves.toMatchObject({ validatedExtension: "pptx" });

    const plainZipPath = await writeFixture(
      "archive.docx",
      zipFixture(["readme.txt"]),
    );
    await expect(
      validateUploadFile({
        filePath: plainZipPath,
        originalName: "archive.docx",
      }),
    ).rejects.toMatchObject({ code: "FILE_MAGIC_BYTE_MISMATCH" });

    // A docx container named .pptx is also a mismatch.
    await expect(
      validateUploadFile({ filePath: docxPath, originalName: "report.pptx" }),
    ).rejects.toMatchObject({ code: "FILE_MAGIC_BYTE_MISMATCH" });
  });

  it("rejects unsupported and milestone-narrowed extensions", async () => {
    const filePath = await writeFixture("notes.txt", PDF_BYTES);
    await expect(
      validateUploadFile({ filePath, originalName: "notes.txt" }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_EXTENSION" });
    const pdfPath = await writeFixture("only-docx.pdf", PDF_BYTES);
    await expect(
      validateUploadFile({
        filePath: pdfPath,
        originalName: "only-docx.pdf",
        permittedExtensions: ["docx"],
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_EXTENSION" });
  });

  it("rejects empty files", async () => {
    const filePath = await writeFixture("empty.pdf", Buffer.alloc(0));
    await expect(
      validateUploadFile({ filePath, originalName: "empty.pdf" }),
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });
});

describe("sanitizeFileName", () => {
  it("strips paths and hostile characters, bounds length", () => {
    expect(sanitizeFileName("../../etc/passwd.pdf")).toBe("passwd.pdf");
    expect(sanitizeFileName('a"b:c.pdf')).toBe("a_b_c.pdf");
    expect(sanitizeFileName("C:\\fakepath\\chapter.pdf")).toBe("chapter.pdf");
    expect(sanitizeFileName("...hidden.pdf")).toBe("hidden.pdf");
    expect(sanitizeFileName("")).toBe("document");
    expect(sanitizeFileName(`${"x".repeat(300)}.pdf`).length).toBe(255);
  });
});

describe("LocalFsStorageAdapter", () => {
  it("round-trips bytes under an opaque partitioned key", async () => {
    const adapter = new LocalFsStorageAdapter({
      root: path.join(dir, "store"),
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    });
    const key = buildStorageObjectKey({
      institutionId: "11111111-1111-4111-8111-111111111111",
      projectId: "22222222-2222-4222-8222-222222222222",
      objectId: "33333333-3333-4333-8333-333333333333",
    });
    expect(key).not.toContain(".pdf");
    await adapter.put({
      key,
      body: Readable.from([PDF_BYTES]),
      contentLength: PDF_BYTES.length,
      contentType: "application/pdf",
      sha256Checksum: createHash("sha256").update(PDF_BYTES).digest("hex"),
    });
    expect(await adapter.exists(key)).toBe(true);
    const stream = await adapter.get(key);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks)).toEqual(PDF_BYTES);
    await adapter.delete(key);
    expect(await adapter.exists(key)).toBe(false);
  });

  it("refuses keys that escape the root", async () => {
    const adapter = new LocalFsStorageAdapter({
      root: path.join(dir, "store"),
      bucket: "clario-local",
      encryptionKeyRef: "local-filesystem-dev-only",
    });
    await expect(adapter.get("../outside")).rejects.toThrow();
    await expect(
      adapter.put({
        key: "../outside",
        body: Readable.from([PDF_BYTES]),
        contentLength: PDF_BYTES.length,
        contentType: "application/pdf",
        sha256Checksum: "0".repeat(64),
      }),
    ).rejects.toThrow();
  });
});

describe("malware scanners (FR-263 fail-closed)", () => {
  it("bypass scanner is deterministic clean (dev only)", async () => {
    const filePath = await writeFixture("scan.pdf", PDF_BYTES);
    await expect(new BypassMalwareScanner().scanFile(filePath)).resolves.toEqual(
      { status: "CLEAN" },
    );
  });

  async function fakeClamd(
    verdict: string,
  ): Promise<{ server: Server; port: number; received: () => Buffer }> {
    const chunks: Buffer[] = [];
    const server = createServer((socket) => {
      socket.on("data", (chunk: Buffer) => {
        chunks.push(chunk);
        const joined = Buffer.concat(chunks);
        // Terminator: final 4-byte zero length after INSTREAM chunks.
        if (joined.length > 10 && joined.subarray(-4).equals(Buffer.alloc(4))) {
          socket.end(`${verdict}\0`);
        }
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("fake clamd did not bind");
    }
    return {
      server,
      port: address.port,
      received: () => Buffer.concat(chunks),
    };
  }

  it("clamd INSTREAM clean verdict", async () => {
    const fake = await fakeClamd("stream: OK");
    try {
      const filePath = await writeFixture("clean.pdf", PDF_BYTES);
      const scanner = new ClamdMalwareScanner({
        host: "127.0.0.1",
        port: fake.port,
        timeoutMs: 5_000,
      });
      await expect(scanner.scanFile(filePath)).resolves.toEqual({
        status: "CLEAN",
      });
      expect(fake.received().subarray(0, 9).toString()).toBe("zINSTREAM");
    } finally {
      fake.server.close();
    }
  });

  it("clamd FOUND verdict carries the signature", async () => {
    const fake = await fakeClamd("stream: Eicar-Test-Signature FOUND");
    try {
      const filePath = await writeFixture("infected.pdf", PDF_BYTES);
      const scanner = new ClamdMalwareScanner({
        host: "127.0.0.1",
        port: fake.port,
        timeoutMs: 5_000,
      });
      await expect(scanner.scanFile(filePath)).resolves.toEqual({
        status: "REJECTED_INFECTED",
        signature: "Eicar-Test-Signature",
      });
    } finally {
      fake.server.close();
    }
  });

  it("unreachable clamd fails closed", async () => {
    const filePath = await writeFixture("unreachable.pdf", PDF_BYTES);
    const scanner = new ClamdMalwareScanner({
      host: "127.0.0.1",
      port: 1,
      timeoutMs: 2_000,
    });
    await expect(scanner.scanFile(filePath)).rejects.toBeInstanceOf(
      MalwareScannerUnavailableError,
    );
  });
});

describe("S3StorageAdapter SigV4 shape", () => {
  it("signs PUT with payload hash + SSE, GET/HEAD/DELETE bodyless", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = (async (url: string | URL, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(init.method === "GET" ? PDF_BYTES : null, {
        status: 200,
      });
    }) as typeof fetch;
    const adapter = new S3StorageAdapter({
      bucket: "clario-docs",
      region: "eu-west-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-example",
      endpoint: "https://s3.example.com",
      encryptionKeyRef: "kms:example",
      fetchImpl,
      now: () => new Date("2027-01-01T12:00:00.000Z"),
    });
    const sha = createHash("sha256").update(PDF_BYTES).digest("hex");
    await adapter.put({
      key: "institutions/a/projects/b/documents/c",
      body: Readable.from([PDF_BYTES]),
      contentLength: PDF_BYTES.length,
      contentType: "application/pdf",
      sha256Checksum: sha,
    });
    const put = calls[0];
    expect(put?.url).toBe(
      "https://s3.example.com/clario-docs/institutions/a/projects/b/documents/c",
    );
    const headers = put?.init.headers as Record<string, string>;
    expect(headers["x-amz-content-sha256"]).toBe(sha);
    expect(headers["x-amz-server-side-encryption"]).toBe("AES256");
    expect(headers.authorization).toContain(
      "AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20270101/eu-west-1/s3/aws4_request",
    );
    expect(headers.authorization).toMatch(/Signature=[0-9a-f]{64}$/);

    const stream = await adapter.get("institutions/a/projects/b/documents/c");
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(chunk as Buffer);
    }
    expect(Buffer.concat(chunks)).toEqual(PDF_BYTES);
    expect(await adapter.exists("k")).toBe(true);
    await adapter.delete("k");
    expect(calls.map((call) => call.init.method)).toEqual([
      "PUT",
      "GET",
      "HEAD",
      "DELETE",
    ]);
  });

  it("provider failure surfaces as storage unavailable", async () => {
    const adapter = new S3StorageAdapter({
      bucket: "clario-docs",
      region: "eu-west-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-example",
      encryptionKeyRef: "kms:example",
      fetchImpl: (async () =>
        new Response("no", { status: 500 })) as typeof fetch,
    });
    await expect(adapter.get("k")).rejects.toThrow(/unavailable/);
    await expect(
      readFile(path.join(dir, "does-not-exist")),
    ).rejects.toThrow();
  });
});
