import { createHash, createHmac } from "node:crypto";
import { Readable } from "node:stream";

import {
  StorageUnavailableError,
  type ObjectStorageAdapter,
  type PutObjectInput,
  type StoredObjectRef,
} from "./storage.types.js";

/**
 * S3-compatible storage driver (production, decision 3).
 *
 * Implemented directly against the S3 REST API with AWS Signature
 * Version 4 signing — no SDK dependency, works against AWS S3 and any
 * S3-compatible provider (endpoint override). Uploads are single-shot
 * streamed PUTs through the API (decision 4) with server-side
 * encryption requested on every object; downloads are streamed back
 * through the API (decision 5), never presigned. Credentials come from
 * env config only (OD-15) and are never logged or recorded — the
 * recorded `encryptionKeyRef` is the provider/KMS reference.
 *
 * The fetch implementation is injectable so signing/request shape is
 * unit-testable without a real bucket; real provider behaviour is a
 * deployment check, stated honestly in the PR body.
 */
export interface S3StorageOptions {
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** e.g. https://s3.eu-west-1.amazonaws.com or a compatible endpoint. */
  endpoint?: string;
  encryptionKeyRef: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function sha256Hex(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

export class S3StorageAdapter implements ObjectStorageAdapter {
  readonly bucket: string;
  readonly encryptionKeyRef: string;
  private readonly region: string;
  private readonly accessKeyId: string;
  private readonly secretAccessKey: string;
  private readonly sessionToken: string | undefined;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;

  constructor(options: S3StorageOptions) {
    this.bucket = options.bucket;
    this.encryptionKeyRef = options.encryptionKeyRef;
    this.region = options.region;
    this.accessKeyId = options.accessKeyId;
    this.secretAccessKey = options.secretAccessKey;
    this.sessionToken = options.sessionToken;
    this.endpoint = (
      options.endpoint ?? `https://s3.${options.region}.amazonaws.com`
    ).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  private objectUrl(key: string): URL {
    const encodedKey = key
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return new URL(`${this.endpoint}/${this.bucket}/${encodedKey}`);
  }

  /**
   * SigV4-signed request. `payloadHash` is the hex SHA-256 of the body
   * (the upload pipeline already computed it) or the empty-string hash
   * for bodyless requests — never UNSIGNED-PAYLOAD, so a tampered body
   * fails signature validation at the provider.
   */
  private signedHeaders(input: {
    method: string;
    url: URL;
    payloadHash: string;
    extraHeaders?: Record<string, string>;
  }): Record<string, string> {
    const timestamp = this.now()
      .toISOString()
      .replace(/[-:]/g, "")
      .replace(/\.\d{3}/, "");
    const date = timestamp.slice(0, 8);
    const headers: Record<string, string> = {
      host: input.url.host,
      "x-amz-content-sha256": input.payloadHash,
      "x-amz-date": timestamp,
      ...(this.sessionToken !== undefined
        ? { "x-amz-security-token": this.sessionToken }
        : {}),
      ...(input.extraHeaders ?? {}),
    };
    const signedHeaderNames = Object.keys(headers)
      .map((name) => name.toLowerCase())
      .sort();
    const canonicalHeaders = signedHeaderNames
      .map(
        (name) =>
          `${name}:${(headers[name] ?? headers[Object.keys(headers).find((k) => k.toLowerCase() === name) ?? ""] ?? "").trim()}\n`,
      )
      .join("");
    const canonicalRequest = [
      input.method,
      input.url.pathname,
      input.url.searchParams.toString(),
      canonicalHeaders,
      signedHeaderNames.join(";"),
      input.payloadHash,
    ].join("\n");
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      timestamp,
      scope,
      sha256Hex(canonicalRequest),
    ].join("\n");
    const signingKey = hmac(
      hmac(hmac(hmac(`AWS4${this.secretAccessKey}`, date), this.region), "s3"),
      "aws4_request",
    );
    const signature = createHmac("sha256", signingKey)
      .update(stringToSign)
      .digest("hex");
    return {
      ...headers,
      authorization:
        `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, ` +
        `SignedHeaders=${signedHeaderNames.join(";")}, Signature=${signature}`,
    };
  }

  private async request(input: {
    method: string;
    key: string;
    payloadHash: string;
    body?: Readable;
    extraHeaders?: Record<string, string>;
  }): Promise<Response> {
    const url = this.objectUrl(input.key);
    const headers = this.signedHeaders({
      method: input.method,
      url,
      payloadHash: input.payloadHash,
      ...(input.extraHeaders !== undefined
        ? { extraHeaders: input.extraHeaders }
        : {}),
    });
    try {
      return await this.fetchImpl(url, {
        method: input.method,
        headers,
        ...(input.body !== undefined
          ? {
              body: Readable.toWeb(input.body) as BodyInit,
              // Node fetch requires duplex for streamed request bodies.
              duplex: "half",
            }
          : {}),
      } as RequestInit);
    } catch {
      throw new StorageUnavailableError(
        "Document storage is unreachable; please retry.",
      );
    }
  }

  async put(input: PutObjectInput): Promise<StoredObjectRef> {
    const response = await this.request({
      method: "PUT",
      key: input.key,
      payloadHash: input.sha256Checksum,
      body: input.body,
      extraHeaders: {
        "content-length": String(input.contentLength),
        "content-type": input.contentType,
        "x-amz-server-side-encryption": "AES256",
      },
    });
    if (!response.ok) {
      throw new StorageUnavailableError(
        `Document storage rejected the upload (HTTP ${String(response.status)}).`,
      );
    }
    return { bucket: this.bucket, key: input.key };
  }

  async get(key: string): Promise<Readable> {
    const response = await this.request({
      method: "GET",
      key,
      payloadHash: sha256Hex(""),
    });
    if (!response.ok || response.body === null) {
      throw new StorageUnavailableError(
        "Stored document bytes are unavailable.",
      );
    }
    return Readable.fromWeb(
      response.body as Parameters<typeof Readable.fromWeb>[0],
    );
  }

  async delete(key: string): Promise<void> {
    const response = await this.request({
      method: "DELETE",
      key,
      payloadHash: sha256Hex(""),
    });
    if (!response.ok && response.status !== 404) {
      throw new StorageUnavailableError(
        `Document storage could not delete the object (HTTP ${String(response.status)}).`,
      );
    }
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.request({
      method: "HEAD",
      key,
      payloadHash: sha256Hex(""),
    });
    return response.ok;
  }
}
