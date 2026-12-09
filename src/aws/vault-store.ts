// Vault file operations backed by S3. Every path is validated and normalized
// with `normalizeVaultPath` and every S3 key is built with `vaultKey` -- no
// other function in this module concatenates a tenant/vault prefix directly.
import type { Readable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  PutObjectTaggingCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import type { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import { Upload } from "@aws-sdk/lib-storage";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { AttachmentEntry } from "../core/types.js";
import { normalizeVaultPath, vaultKey } from "../core/paths.js";
import { PRESIGN_SECONDS } from "../jobs/limits.js";
import { getTenantClients } from "./tenant-creds.js";
import type { VaultObjectKind } from "../mcp/deps.js";

export class PreconditionFailed extends Error {
  currentEtag: string;

  constructor(currentEtag: string) {
    super(`precondition failed; current etag is ${currentEtag}`);
    this.name = "PreconditionFailed";
    this.currentEtag = currentEtag;
  }
}

export class DestinationExists extends Error {
  constructor(path: string) {
    super(`destination already exists: ${path}`);
    this.name = "DestinationExists";
  }
}

export interface VaultListing {
  folders: string[];
  notes: Array<{ path: string; size: number; modified: string }>;
  attachments: AttachmentEntry[];
}

export interface VaultObject {
  content: string;
  etag: string;
  size: number;
  lastModified: string;
  metadata: Record<string, string>;
}

function bucketName(): string {
  const bucket = process.env.BUCKET;
  if (!bucket) throw new Error("BUCKET is not set");
  return bucket;
}

function stripQuotes(etag: string | undefined): string {
  return (etag ?? "").replace(/^"|"$/g, "");
}

function isNotFound(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  if (!e) return false;
  if (e.name === "NoSuchKey" || e.name === "NotFound") return true;
  return e.$metadata?.httpStatusCode === 404;
}

function isPreconditionFailed(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  if (!e) return false;
  if (e.name === "PreconditionFailed") return true;
  return e.$metadata?.httpStatusCode === 412;
}

/** Build an S3 CopySource value that keeps "/" as a path separator but
 * percent-encodes each segment, as CopyObject requires. */
function copySource(bucket: string, key: string): string {
  return `${bucket}/${key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

/** Presigned URLs are never clamped below this (role-chained sessions last at
 * most an hour, so asking for more would re-assume the role on every call). */
const PRESIGN_MIN_VALIDITY_MS = 30 * 60 * 1000;

/** Credentials a streamed (multipart) upload must start with: longer than the
 * jobs Lambda's 15-minute timeout. */
const STREAM_UPLOAD_MIN_VALIDITY_MS = 20 * 60 * 1000;

const presigners = new WeakMap<S3Client, S3Client>();

/** A client for presigning only: same credentials and region as `s3`, but
 * with flexible checksums limited to operations that require them. With the
 * SDK's default ("WHEN_SUPPORTED"), a presigned PutObject URL carries
 * `x-amz-checksum-crc32` for an EMPTY body (`AAAAAA==`), and S3 rejects the
 * browser's upload of the real zip against it. */
function presignerFor(s3: S3Client): S3Client {
  let presigner = presigners.get(s3);
  if (!presigner) {
    presigner = new S3Client({
      credentials: s3.config.credentials,
      region: s3.config.region,
      requestChecksumCalculation: "WHEN_REQUIRED",
    });
    presigners.set(s3, presigner);
  }
  return presigner;
}

export class VaultStore {
  private readonly tenantId: string;
  private readonly vaultId: string;
  private readonly injectedS3?: S3Client;

  constructor(tenantId: string, vaultId: string, clients?: { s3?: S3Client; vectors?: S3VectorsClient }) {
    this.tenantId = tenantId;
    this.vaultId = vaultId;
    this.injectedS3 = clients?.s3;
  }

  private async client(): Promise<S3Client> {
    return (await this.clientsInfo()).s3;
  }

  /** The S3 client and, for a real (non-injected) tenant client, its credentials'
   * expiry -- used by presign* to clamp the requested lifetime. An injected
   * client (tests) has no such expiry, so presigning is unclamped. */
  private async clientsInfo(minValidityMs?: number): Promise<{ s3: S3Client; expiresAt: number | null }> {
    if (this.injectedS3) return { s3: this.injectedS3, expiresAt: null };
    const { s3, expiresAt } = await getTenantClients(this.tenantId, minValidityMs);
    return { s3, expiresAt };
  }

  /** Credentials (and a client) good for at least PRESIGN_MIN_VALIDITY_MS, so a
   * presigned URL is never clamped down to the last few minutes of a cached
   * role-chained session (which would otherwise leave a Download link that
   * expires before anyone clicks it). */
  private async presignInfo(): Promise<{ s3: S3Client; expiresAt: number | null }> {
    const info = await this.clientsInfo(PRESIGN_MIN_VALIDITY_MS);
    return { s3: presignerFor(info.s3), expiresAt: info.expiresAt };
  }

  private key(path: string): string {
    return vaultKey(this.tenantId, this.vaultId, "vault", normalizeVaultPath(path));
  }

  private rootPrefix(): string {
    return vaultKey(this.tenantId, this.vaultId, "vault", "");
  }

  /** Builds the S3 key for an object helper call: "vault" paths are
   * vault-relative and validated; "imports"/"exports" names are job-controlled
   * zip filenames, used as-is. */
  private objectKey(kind: VaultObjectKind, name: string): string {
    return kind === "vault" ? this.key(name) : vaultKey(this.tenantId, this.vaultId, kind, name);
  }

  async list(path: string): Promise<VaultListing> {
    const normalized = path === "" || path === "." ? "" : normalizeVaultPath(path);
    const rootPrefix = this.rootPrefix();
    const base = normalized === "" ? rootPrefix : `${vaultKey(this.tenantId, this.vaultId, "vault", normalized)}/`;

    const s3 = await this.client();
    const folders: string[] = [];
    const notes: Array<{ path: string; size: number; modified: string }> = [];
    const attachments: AttachmentEntry[] = [];
    let continuationToken: string | undefined;

    do {
      const res = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucketName(),
          Prefix: base,
          Delimiter: "/",
          ContinuationToken: continuationToken,
        }),
      );

      for (const prefix of res.CommonPrefixes ?? []) {
        if (!prefix.Prefix) continue;
        const relative = prefix.Prefix.slice(rootPrefix.length).replace(/\/$/, "");
        if (relative) folders.push(relative);
      }

      for (const object of res.Contents ?? []) {
        if (!object.Key || object.Key.endsWith("/")) continue;
        const relative = object.Key.slice(rootPrefix.length);
        if (object.Key.endsWith(".md")) {
          notes.push({
            path: relative,
            size: object.Size ?? 0,
            modified: (object.LastModified ?? new Date(0)).toISOString(),
          });
        } else {
          attachments.push({
            path: relative,
            size: object.Size ?? 0,
            modified: (object.LastModified ?? new Date(0)).toISOString(),
          });
        }
      }

      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);

    return { folders, notes, attachments };
  }

  async read(path: string): Promise<VaultObject | null> {
    const key = this.key(path);
    const s3 = await this.client();
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
      const content = (await res.Body?.transformToString("utf-8")) ?? "";
      return {
        content,
        etag: stripQuotes(res.ETag),
        size: res.ContentLength ?? Buffer.byteLength(content, "utf8"),
        lastModified: (res.LastModified ?? new Date(0)).toISOString(),
        metadata: res.Metadata ?? {},
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async write(
    path: string,
    content: string,
    ifMatch?: string,
    metadata?: Record<string, string>,
  ): Promise<{ etag: string }> {
    const key = this.key(path);
    const s3 = await this.client();
    try {
      const res = await s3.send(
        new PutObjectCommand({
          Bucket: bucketName(),
          Key: key,
          Body: content,
          ContentType: "text/markdown; charset=utf-8",
          ...(ifMatch !== undefined ? { IfMatch: ifMatch } : {}),
          ...(metadata !== undefined ? { Metadata: metadata } : {}),
        }),
      );
      return { etag: stripQuotes(res.ETag) };
    } catch (err) {
      if (ifMatch !== undefined && isPreconditionFailed(err)) {
        const head = await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }));
        throw new PreconditionFailed(stripQuotes(head.ETag));
      }
      throw err;
    }
  }

  async delete(path: string): Promise<void> {
    const key = this.key(path);
    const s3 = await this.client();
    await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: key }));
  }

  async move(from: string, to: string): Promise<void> {
    const fromKey = this.key(from);
    const toKey = this.key(to);
    const s3 = await this.client();

    if (await this.headExists(s3, toKey)) {
      throw new DestinationExists(normalizeVaultPath(to));
    }

    await s3.send(
      new CopyObjectCommand({
        Bucket: bucketName(),
        Key: toKey,
        CopySource: copySource(bucketName(), fromKey),
      }),
    );
    await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: fromKey }));
  }

  async head(path: string): Promise<{ etag: string } | null> {
    const key = this.key(path);
    const s3 = await this.client();
    try {
      const res = await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }));
      return { etag: stripQuotes(res.ETag) };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async exists(path: string): Promise<boolean> {
    const key = this.key(path);
    const s3 = await this.client();
    return this.headExists(s3, key);
  }

  private async headExists(s3: S3Client, key: string): Promise<boolean> {
    try {
      await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }));
      return true;
    } catch (err) {
      if (isNotFound(err)) return false;
      throw err;
    }
  }

  async putObject(
    kind: VaultObjectKind,
    name: string,
    body: Buffer | Readable,
    contentType: string,
    metadata?: Record<string, string>,
    opts?: { tagging?: string },
  ): Promise<{ etag: string }> {
    const key = this.objectKey(kind, name);
    // A streamed body is a long multipart upload (an export zip) that keeps
    // this one client for its whole life; start it with credentials that
    // outlive the jobs Lambda's 15-minute run, or a cached session expiring
    // mid-upload fails its later parts with ExpiredToken.
    const { s3 } = await this.clientsInfo(Buffer.isBuffer(body) ? undefined : STREAM_UPLOAD_MIN_VALIDITY_MS);
    const params = {
      Bucket: bucketName(),
      Key: key,
      Body: body,
      ContentType: contentType,
      ...(metadata !== undefined ? { Metadata: metadata } : {}),
      ...(opts?.tagging !== undefined ? { Tagging: opts.tagging } : {}),
    };

    if (Buffer.isBuffer(body)) {
      const res = await s3.send(new PutObjectCommand(params));
      return { etag: stripQuotes(res.ETag) };
    }

    const upload = new Upload({ client: s3, params, queueSize: 4, partSize: 8 * 1024 * 1024 });
    const res = await upload.done();
    return { etag: stripQuotes(res.ETag) };
  }

  async getObjectStream(
    kind: VaultObjectKind,
    name: string,
  ): Promise<{ body: Readable; contentType: string | null; size: number; lastModified: string; metadata: Record<string, string> } | null> {
    const key = this.objectKey(kind, name);
    const s3 = await this.client();
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: key }));
      return {
        body: res.Body as Readable,
        contentType: res.ContentType ?? null,
        size: res.ContentLength ?? 0,
        lastModified: (res.LastModified ?? new Date(0)).toISOString(),
        metadata: res.Metadata ?? {},
      };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async headObject(kind: VaultObjectKind, name: string): Promise<{ size: number; etag: string } | null> {
    const key = this.objectKey(kind, name);
    const s3 = await this.client();
    try {
      const res = await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: key }));
      return { size: res.ContentLength ?? 0, etag: stripQuotes(res.ETag) };
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  /** Every key under the vault's `vault/` prefix (any extension) -- used by export. */
  async listObjects(): Promise<Array<{ path: string; size: number; lastModified: string; etag: string }>> {
    const rootPrefix = this.rootPrefix();
    const s3 = await this.client();
    const objects: Array<{ path: string; size: number; lastModified: string; etag: string }> = [];
    let continuationToken: string | undefined;

    do {
      const res = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucketName(),
          Prefix: rootPrefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const object of res.Contents ?? []) {
        if (!object.Key) continue;
        objects.push({
          path: object.Key.slice(rootPrefix.length),
          size: object.Size ?? 0,
          lastModified: (object.LastModified ?? new Date(0)).toISOString(),
          etag: stripQuotes(object.ETag),
        });
      }

      continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (continuationToken);

    return objects;
  }

  async tagEphemeral(kind: VaultObjectKind, name: string): Promise<void> {
    const key = this.objectKey(kind, name);
    const s3 = await this.client();
    await s3.send(
      new PutObjectTaggingCommand({
        Bucket: bucketName(),
        Key: key,
        Tagging: { TagSet: [{ Key: "ephemeral", Value: "true" }] },
      }),
    );
  }

  /** Clamps `seconds` to at most PRESIGN_SECONDS and, for a real (non-injected)
   * tenant client, the credentials' remaining lifetime minus 60s. An injected
   * client (tests) has no credential expiry to clamp against. */
  private static clampedExpirySeconds(seconds: number, expiresAt: number | null): number {
    if (expiresAt === null) return seconds;
    const remaining = Math.floor((expiresAt - Date.now()) / 1000) - 60;
    return Math.max(0, Math.min(seconds, PRESIGN_SECONDS, remaining));
  }

  async presignUpload(kind: VaultObjectKind, name: string, contentType: string, seconds: number): Promise<{ url: string; expiresAt: string }> {
    const key = this.objectKey(kind, name);
    const { s3, expiresAt } = await this.presignInfo();
    const expiresIn = VaultStore.clampedExpirySeconds(seconds, expiresAt);
    const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: bucketName(), Key: key, ContentType: contentType }), { expiresIn });
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
  }

  async presignDownload(
    kind: VaultObjectKind,
    name: string,
    seconds: number,
    overrides?: { contentType?: string; disposition?: string },
  ): Promise<{ url: string; expiresAt: string }> {
    const key = this.objectKey(kind, name);
    const { s3, expiresAt } = await this.presignInfo();
    const expiresIn = VaultStore.clampedExpirySeconds(seconds, expiresAt);
    const command = new GetObjectCommand({
      Bucket: bucketName(),
      Key: key,
      ...(overrides?.contentType !== undefined ? { ResponseContentType: overrides.contentType } : {}),
      ...(overrides?.disposition !== undefined ? { ResponseContentDisposition: overrides.disposition } : {}),
    });
    const url = await getSignedUrl(s3, command, { expiresIn });
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
  }

  /** A presigned S3 POST for an attachment upload (unlike presignUpload's PUT): the policy
   * binds the exact key, content type and a content-length-range of 0..maxBytes, so a larger
   * body or another key is rejected by S3 itself. Same credential-lifetime clamp as
   * presignUpload/presignDownload; no need for presignInfo's checksum-stripped client -- POST
   * uploads never carry the flexible-checksum query params that break a presigned PUT. */
  async presignPost(
    kind: "vault",
    name: string,
    contentType: string,
    maxBytes: number,
    seconds: number,
  ): Promise<{ url: string; fields: Record<string, string>; expiresAt: string }> {
    const key = this.objectKey(kind, name);
    const { s3, expiresAt } = await this.clientsInfo(PRESIGN_MIN_VALIDITY_MS);
    const expiresIn = VaultStore.clampedExpirySeconds(seconds, expiresAt);
    const { url, fields } = await createPresignedPost(s3, {
      Bucket: bucketName(),
      Key: key,
      Conditions: [
        ["content-length-range", 0, maxBytes],
        ["eq", "$Content-Type", contentType],
        ["eq", "$key", key],
      ],
      Fields: { "Content-Type": contentType },
      Expires: expiresIn,
    });
    return { url, fields, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
  }
}
