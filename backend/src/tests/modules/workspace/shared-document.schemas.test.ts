import {
  createSharedDocumentRequestDtoSchema,
  patchSharedDocumentRequestDtoSchema,
  promoteSharedDocumentRequestDtoSchema,
  sharedDocumentDtoSchema,
} from "@clario/shared-contracts";
import { describe, expect, it } from "vitest";

import {
  createSharedDocumentBodySchema,
  listSharedDocumentsQuerySchema,
  patchSharedDocumentBodySchema,
  promoteSharedDocumentBodySchema,
} from "../../../modules/workspace/shared-document.schemas.js";

/** F-37 boundary + shared contracts (Slice 5 Step 5). */

const UUID = "00000000-0000-4000-8000-000000000000";

describe("shared document create body (FR-122/FR-124)", () => {
  it("accepts title, optional milestone tag and notes", () => {
    const parsed = createSharedDocumentBodySchema.parse({
      document_title: "  Chapter Two Draft  ",
      target_milestone_id: UUID,
      revision_notes: "First draft.",
    });
    expect(parsed.document_title).toBe("Chapter Two Draft");
    expect(parsed.target_milestone_id).toBe(UUID);
  });

  it("rejects short/long titles, scope smuggling and oversized notes", () => {
    expect(
      createSharedDocumentBodySchema.safeParse({ document_title: "ab" })
        .success,
    ).toBe(false);
    expect(
      createSharedDocumentBodySchema.safeParse({
        document_title: "x".repeat(151),
      }).success,
    ).toBe(false);
    expect(
      createSharedDocumentBodySchema.safeParse({
        document_title: "Chapter Two",
        programme_id: UUID,
      }).success,
    ).toBe(false);
    expect(
      createSharedDocumentBodySchema.safeParse({
        document_title: "Chapter Two",
        revision_notes: "x".repeat(501),
      }).success,
    ).toBe(false);
  });
});

describe("shared document patch/promote/list schemas", () => {
  it("patch requires at least one field; null clears the tag", () => {
    expect(patchSharedDocumentBodySchema.safeParse({}).success).toBe(false);
    expect(
      patchSharedDocumentBodySchema.parse({ target_milestone_id: null }),
    ).toEqual({ target_milestone_id: null });
  });

  it("promote requires a milestone and bounds the revision summary", () => {
    expect(promoteSharedDocumentBodySchema.safeParse({}).success).toBe(false);
    expect(
      promoteSharedDocumentBodySchema.parse({
        milestone_id: UUID,
        revision_number: 3,
      }).revision_number,
    ).toBe(3);
    expect(
      promoteSharedDocumentBodySchema.safeParse({
        milestone_id: UUID,
        revision_summary: "short",
      }).success,
    ).toBe(false);
  });

  it("list defaults to ACTIVE with bounded limit", () => {
    expect(listSharedDocumentsQuerySchema.parse({})).toEqual({
      status: "ACTIVE",
      limit: 50,
    });
    expect(
      listSharedDocumentsQuerySchema.safeParse({ status: "DELETED" }).success,
    ).toBe(false);
  });
});

describe("shared contracts mirror (F-37)", () => {
  it("request DTOs are strict and title-bounded", () => {
    expect(
      createSharedDocumentRequestDtoSchema.safeParse({
        documentTitle: "Chapter Two",
        institutionId: UUID,
      }).success,
    ).toBe(false);
    expect(
      patchSharedDocumentRequestDtoSchema.safeParse({}).success,
    ).toBe(false);
    expect(
      promoteSharedDocumentRequestDtoSchema.parse({ milestoneId: UUID })
        .milestoneId,
    ).toBe(UUID);
  });

  it("document DTO allows coordinator-null content fields", () => {
    const parsed = sharedDocumentDtoSchema.parse({
      id: UUID,
      groupId: UUID,
      projectId: UUID,
      documentTitle: null,
      targetMilestoneId: null,
      targetMilestoneTitle: null,
      targetMilestoneSequenceNumber: null,
      status: "ACTIVE",
      currentRevisionNumber: 1,
      latestRevision: {
        id: UUID,
        sharedDocumentId: UUID,
        revisionNumber: 1,
        storageObjectId: UUID,
        downloadPath: null,
        sanitizedFileName: null,
        validatedExtension: "pdf",
        fileSizeBytes: 10,
        uploadedByUserId: UUID,
        uploadedByFullName: "Adaeze Okonkwo",
        revisionNotes: null,
        createdAtUtc: "2027-01-02T00:00:00.000Z",
      },
      lastUploadedByUserId: UUID,
      lastUploadedByFullName: "Adaeze Okonkwo",
      createdAtUtc: "2027-01-02T00:00:00.000Z",
      updatedAtUtc: "2027-01-02T00:00:00.000Z",
      idempotentReplay: false,
    });
    expect(parsed.documentTitle).toBeNull();
  });
});
