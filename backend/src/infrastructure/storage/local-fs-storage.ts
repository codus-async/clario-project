import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, rm } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import {
  StorageUnavailableError,
  type ObjectStorageAdapter,
  type PutObjectInput,
  type StoredObjectRef,
} from "./storage.types.js";

/**
 * Local-filesystem storage driver (dev/test only; production config
 * rejects it — see `config/env.ts`). Keys map to paths under the root;
 * every key is resolved and containment-checked so a crafted key can
 * never escape the root. Writes go to a temp sibling then rename, so a
 * crashed upload never leaves a truncated object at its final key.
 */
export class LocalFsStorageAdapter implements ObjectStorageAdapter {
  readonly bucket: string;
  readonly encryptionKeyRef: string;
  private readonly root: string;

  constructor(options: {
    root: string;
    bucket: string;
    encryptionKeyRef: string;
  }) {
    this.root = path.resolve(options.root);
    this.bucket = options.bucket;
    this.encryptionKeyRef = options.encryptionKeyRef;
  }

  private resolveKey(key: string): string {
    const resolved = path.resolve(this.root, key);
    if (
      resolved !== this.root &&
      !resolved.startsWith(`${this.root}${path.sep}`)
    ) {
      throw new StorageUnavailableError("Storage key escapes the root.");
    }
    return resolved;
  }

  async put(input: PutObjectInput): Promise<StoredObjectRef> {
    const destination = this.resolveKey(input.key);
    const temp = `${destination}.uploading-${String(process.pid)}`;
    try {
      await mkdir(path.dirname(destination), { recursive: true });
      await pipeline(input.body, createWriteStream(temp, { flags: "w" }));
      const { rename } = await import("node:fs/promises");
      await rename(temp, destination);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      if (error instanceof StorageUnavailableError) {
        throw error;
      }
      throw new StorageUnavailableError(
        "Local document storage could not store the upload.",
      );
    }
    return { bucket: this.bucket, key: input.key };
  }

  async get(key: string): Promise<Readable> {
    const source = this.resolveKey(key);
    try {
      await access(source);
    } catch {
      throw new StorageUnavailableError(
        "Stored document bytes are unavailable.",
      );
    }
    return createReadStream(source);
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolveKey(key), { force: true });
  }

  async exists(key: string): Promise<boolean> {
    try {
      await access(this.resolveKey(key));
      return true;
    } catch {
      return false;
    }
  }
}
