// Tenant-scoped index storage: per-note JSON sidecars, a gzipped link graph,
// and a gzipped MiniSearch lexical index, all under tenants/{id}/index/.
import { gunzip, gzip } from "node:zlib";
import { promisify } from "node:util";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import type { S3VectorsClient } from "@aws-sdk/client-s3vectors";
import type MiniSearch from "minisearch";
import {
  loadLexical as loadLexicalIndex,
  serializeLexical,
  type LexicalNoteInput,
} from "../core/lexical.js";
import { noteId, vaultKey } from "../core/paths.js";
import type { Graph, Sidecar, TasksIndex } from "../core/types.js";
import { getTenantClients } from "./tenant-creds.js";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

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

function isRetryable(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  if (!e) return false;
  if (e.name === "PreconditionFailed" || e.name === "ConditionalRequestConflict") return true;
  return e.$metadata?.httpStatusCode === 412 || e.$metadata?.httpStatusCode === 409;
}

function jitteredBackoffMs(): number {
  return 100 + Math.random() * 300; // 100-400ms
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class IndexStore {
  private readonly tenantId: string;
  private readonly vaultId: string;
  private readonly injectedS3?: S3Client;

  constructor(tenantId: string, vaultId: string, clients?: { s3?: S3Client; vectors?: S3VectorsClient }) {
    this.tenantId = tenantId;
    this.vaultId = vaultId;
    this.injectedS3 = clients?.s3;
  }

  private async client(): Promise<S3Client> {
    if (this.injectedS3) return this.injectedS3;
    const { s3 } = await getTenantClients(this.tenantId);
    return s3;
  }

  private sidecarKey(path: string): string {
    return vaultKey(this.tenantId, this.vaultId, "index", `notes/${noteId(path)}.json`);
  }

  private graphKey(): string {
    return vaultKey(this.tenantId, this.vaultId, "index", "graph.json.gz");
  }

  private lexicalKey(): string {
    return vaultKey(this.tenantId, this.vaultId, "index", "lexical.json.gz");
  }

  private tasksKey(): string {
    return vaultKey(this.tenantId, this.vaultId, "index", "tasks.json.gz");
  }

  async getSidecar(path: string): Promise<Sidecar | null> {
    const s3 = await this.client();
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: this.sidecarKey(path) }));
      const text = (await res.Body?.transformToString("utf-8")) ?? "";
      return JSON.parse(text) as Sidecar;
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async putSidecar(sidecar: Sidecar): Promise<void> {
    const s3 = await this.client();
    await s3.send(
      new PutObjectCommand({
        Bucket: bucketName(),
        Key: this.sidecarKey(sidecar.path),
        Body: JSON.stringify(sidecar),
        ContentType: "application/json",
      }),
    );
  }

  async deleteSidecar(path: string): Promise<void> {
    const s3 = await this.client();
    await s3.send(new DeleteObjectCommand({ Bucket: bucketName(), Key: this.sidecarKey(path) }));
  }

  async loadGraph(): Promise<{ graph: Graph; etag: string | null }> {
    const s3 = await this.client();
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: this.graphKey() }));
      const bytes = (await res.Body?.transformToByteArray()) ?? new Uint8Array();
      const json = await gunzipAsync(Buffer.from(bytes));
      return { graph: JSON.parse(json.toString("utf-8")) as Graph, etag: stripQuotes(res.ETag) };
    } catch (err) {
      if (isNotFound(err)) return { graph: { version: 1, notes: {} }, etag: null };
      throw err;
    }
  }

  async saveGraph(graph: Graph, ifMatch: string | null): Promise<string> {
    const s3 = await this.client();
    const body = await gzipAsync(Buffer.from(JSON.stringify(graph), "utf-8"));
    const res = await s3.send(
      new PutObjectCommand({
        Bucket: bucketName(),
        Key: this.graphKey(),
        Body: body,
        ContentType: "application/gzip",
        ...(ifMatch === null ? { IfNoneMatch: "*" } : { IfMatch: ifMatch }),
      }),
    );
    return stripQuotes(res.ETag);
  }

  async loadLexical(): Promise<{ index: MiniSearch<LexicalNoteInput> | null; etag: string | null }> {
    const s3 = await this.client();
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: this.lexicalKey() }));
      const bytes = (await res.Body?.transformToByteArray()) ?? new Uint8Array();
      const json = await gunzipAsync(Buffer.from(bytes));
      return { index: loadLexicalIndex(json.toString("utf-8")), etag: stripQuotes(res.ETag) };
    } catch (err) {
      if (isNotFound(err)) return { index: null, etag: null };
      throw err;
    }
  }

  async saveLexical(index: MiniSearch<LexicalNoteInput>, ifMatch: string | null): Promise<string> {
    const s3 = await this.client();
    const body = await gzipAsync(Buffer.from(serializeLexical(index), "utf-8"));
    const res = await s3.send(
      new PutObjectCommand({
        Bucket: bucketName(),
        Key: this.lexicalKey(),
        Body: body,
        ContentType: "application/gzip",
        ...(ifMatch === null ? { IfNoneMatch: "*" } : { IfMatch: ifMatch }),
      }),
    );
    return stripQuotes(res.ETag);
  }

  async headGraphEtag(): Promise<string | null> {
    const s3 = await this.client();
    try {
      const res = await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: this.graphKey() }));
      return stripQuotes(res.ETag);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }> {
    const s3 = await this.client();
    try {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucketName(), Key: this.tasksKey() }));
      const bytes = (await res.Body?.transformToByteArray()) ?? new Uint8Array();
      const json = await gunzipAsync(Buffer.from(bytes));
      return { index: JSON.parse(json.toString("utf-8")) as TasksIndex, etag: stripQuotes(res.ETag) };
    } catch (err) {
      if (isNotFound(err)) return { index: null, etag: null };
      throw err;
    }
  }

  async saveTasks(index: TasksIndex, ifMatch: string | null): Promise<string> {
    const s3 = await this.client();
    const body = await gzipAsync(Buffer.from(JSON.stringify(index), "utf-8"));
    const res = await s3.send(
      new PutObjectCommand({
        Bucket: bucketName(),
        Key: this.tasksKey(),
        Body: body,
        ContentType: "application/gzip",
        ...(ifMatch === null ? { IfNoneMatch: "*" } : { IfMatch: ifMatch }),
      }),
    );
    return stripQuotes(res.ETag);
  }

  async headTasksEtag(): Promise<string | null> {
    const s3 = await this.client();
    try {
      const res = await s3.send(new HeadObjectCommand({ Bucket: bucketName(), Key: this.tasksKey() }));
      return stripQuotes(res.ETag);
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async withRetry<T>(fn: (attempt: number) => Promise<T>, attempts = 5): Promise<T> {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        return await fn(attempt);
      } catch (err) {
        if (attempt === attempts || !isRetryable(err)) throw err;
        await sleep(jitteredBackoffMs());
      }
    }
    // Unreachable: the loop above always returns or throws.
    throw new Error("withRetry: exhausted attempts without a result");
  }
}
