import type { Readable } from "node:stream";

/**
 * Document storage port (F-76–F-78, Slice 5 Step 0).
 *
 * Approved decision 3: S3-compatible object storage in production behind
 * this adapter, local-filesystem driver for dev/test, never DB blobs.
 * Decision 4/5: single-shot streamed upload through the API and
 * API-streamed downloads — no presigned URLs in v1, so authorization is
 * re-checked on every byte request. Presigned quarantine/multipart
 * hardening lands later behind this same interface.
 *
 * Object keys are opaque, partitioned by institution/project (FR-262,
 * BR-01) and treated as unguessable — never as authorization. User
 * filenames never appear in a key.
 */
export interface StoredObjectRef {
  bucket: string;
  key: string;
}

export interface PutObjectInput {
  key: string;
  body: Readable;
  contentLength: number;
  contentType: string;
  sha256Checksum: string;
}

export interface ObjectStorageAdapter {
  /** Bucket recorded on `storage_objects.storage_bucket`. */
  readonly bucket: string;
  /**
   * Recorded as `storage_objects.encryption_key_ref`: provider/KMS key
   * reference, or the documented local-driver sentinel. Never a key.
   */
  readonly encryptionKeyRef: string;
  put(input: PutObjectInput): Promise<StoredObjectRef>;
  /** Streamed read for the authorised download route (F-77). */
  get(key: string): Promise<Readable>;
  /**
   * Deletes bytes for non-formal objects and orphan cleanup only.
   * Formal submission versions are immutable (BR-11) — callers must
   * never delete an `is_immutable_formal_version` object.
   */
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

/** Raised when the storage backend cannot complete an operation. */
export class StorageUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StorageUnavailableError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Builds the opaque object key for one document: partitioned by
 * institution and project (FR-262) with a random UUID leaf, so keys are
 * unguessable and carry no user-controlled content.
 */
export function buildStorageObjectKey(input: {
  institutionId: string;
  projectId: string;
  objectId: string;
}): string {
  return `institutions/${input.institutionId}/projects/${input.projectId}/documents/${input.objectId}`;
}
