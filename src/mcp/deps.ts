// Structural interfaces the MCP tools depend on. The real AWS-backed classes
// (src/aws/vault-store.ts, index-store.ts, vectors.ts, bedrock.ts) are written
// concurrently by another task and satisfy these shapes structurally — this
// file must not import them.
import type { Readable } from "node:stream";
import type MiniSearch from "minisearch";
import type { LexicalNoteInput } from "../core/lexical.js";
import type { AttachmentEntry, Graph, JobMessage, JobRecord, Sidecar, TasksIndex, VaultRecord } from "../core/types.js";
import type { EntitlementOverrides, PlanId } from "../../lib/plans.js";

/** Object-kind for the job helpers below: "vault" paths are vault-relative and
 * validated with normalizeVaultPath; "imports"/"exports" names are job-controlled
 * zip filenames (see src/core/paths.ts vaultKey and docs/specs/2026-10-03-m3b-import-export-design.md §2). */
export type VaultObjectKind = "vault" | "imports" | "exports";

export interface VaultStoreLike {
  list(path: string): Promise<{ folders: string[]; notes: Array<{ path: string; size: number; modified: string }>; attachments: AttachmentEntry[] }>;
  read(path: string): Promise<{ content: string; etag: string; size: number; lastModified: string; metadata: Record<string, string> } | null>;
  /** The note's current etag without its body (HeadObject), or null when it does not exist. */
  head(path: string): Promise<{ etag: string } | null>;
  write(path: string, content: string, ifMatch?: string, metadata?: Record<string, string>): Promise<{ etag: string }>;
  delete(path: string): Promise<void>;
  move(from: string, to: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  /** Write a raw object (zip, attachment) under `kind`. A Readable body streams via multipart upload. */
  putObject(
    kind: VaultObjectKind,
    name: string,
    body: Buffer | Readable,
    contentType: string,
    metadata?: Record<string, string>,
    opts?: { tagging?: string },
  ): Promise<{ etag: string }>;
  getObjectStream(
    kind: VaultObjectKind,
    name: string,
  ): Promise<{ body: Readable; contentType: string | null; size: number; lastModified: string; metadata: Record<string, string> } | null>;
  headObject(kind: VaultObjectKind, name: string): Promise<{ size: number; etag: string } | null>;
  /** Every key under the vault's `vault/` prefix, any extension. */
  listObjects(): Promise<Array<{ path: string; size: number; lastModified: string; etag: string }>>;
  /** Tags the object `ephemeral=true` so the bucket lifecycle rule expires it. */
  tagEphemeral(kind: VaultObjectKind, name: string): Promise<void>;
  presignUpload(kind: VaultObjectKind, name: string, contentType: string, seconds: number): Promise<{ url: string; expiresAt: string }>;
  /** `overrides` (attachments) sets S3's response-content-type /
   * response-content-disposition on the signed GET, so the served headers do not depend
   * on whatever Content-Type the object was stored with. */
  presignDownload(
    kind: VaultObjectKind,
    name: string,
    seconds: number,
    overrides?: { contentType?: string; disposition?: string },
  ): Promise<{ url: string; expiresAt: string }>;
  /** A presigned S3 POST (not PUT) for an attachment upload, whose policy binds the exact
   * key, content type and a `content-length-range` of 0..maxBytes (attachments). */
  presignPost(
    kind: "vault",
    name: string,
    contentType: string,
    maxBytes: number,
    seconds: number,
  ): Promise<{ url: string; fields: Record<string, string>; expiresAt: string }>;
}

export interface IndexStoreLike {
  loadGraph(): Promise<{ graph: Graph; etag: string | null }>;
  loadLexical(): Promise<{ index: MiniSearch<LexicalNoteInput> | null; etag: string | null }>;
  headGraphEtag(): Promise<string | null>;
  getSidecar(path: string): Promise<Sidecar | null>;
  loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }>;
  headTasksEtag(): Promise<string | null>;
}

export interface VectorStoreLike {
  query(
    vector: number[],
    topK: number,
    filter?: { path?: string },
  ): Promise<Array<{ id: string; score: number; metadata: { path: string; headingPath: string; tags: string[]; excerpt: string } }>>;
}

export interface TenantRecord {
  tenantId: string;
  plan: PlanId;
  /** Counted but never blocked (the owner, support exceptions). */
  unmetered: boolean;
  overrides: EntitlementOverrides;
  email: string | null;
  createdAt: string;
  updatedAt: string;
  defaultVaultId: string | null;
}

export interface UsageCounters {
  agentOperations: number;
  semanticSearches: number;
  /** Bytes counted at issuance (attachments): incremented by object size when
   * `get_attachment_url` or `read_attachment` succeeds, regardless of whether the link is ever used. */
  egressBytes: number;
}
export type UsageField = keyof UsageCounters;

/**
 * Per-tenant preferences surfaced through the OpenAI structured-settings
 * extension (`openai/settings`: get_settings / update_settings) and read by the
 * vault viewer. Stored on the tenant's `SETTINGS` row; absent fields take
 * DEFAULT_SETTINGS (src/mcp/settings.ts).
 */
export interface TenantSettings {
  /** The viewer re-renders the open note in place when it changes elsewhere (chat, web app, sync). */
  viewerLiveUpdates: boolean;
  /** Seconds between the viewer's version checks of the open note. */
  viewerRefreshSeconds: number;
  /** The viewer tells the chat which note is open (ui/update-model-context). */
  viewerShareOpenNote: boolean;
}

export interface TenantStoreLike {
  /** The META row, or null when the tenant has none (callers apply the founder/free default). */
  getTenant(tenantId: string): Promise<TenantRecord | null>;
  getUsage(tenantId: string, month: string): Promise<UsageCounters>;
  /** Atomic ADD; returns the month's counters after the increment. */
  incrementUsage(tenantId: string, month: string, field: UsageField, by?: number): Promise<UsageCounters>;
  /** Atomic ADD on `RATE#<clientKey>#<window>`; returns the count in that window. The row expires via TTL. */
  incrementRate(tenantId: string, clientKey: string, window: string, ttlSeconds: number): Promise<number>;
  /** Every `VAULT#` row for the tenant, sorted by name. */
  listVaults(tenantId: string): Promise<VaultRecord[]>;
  putVault(tenantId: string, record: VaultRecord): Promise<void>;
  /** Sets the tenant's default vault; rejects (ConditionalCheckFailedException) when there is no META row. */
  setDefaultVault(tenantId: string, vaultId: string): Promise<void>;
  /** Writes a `JOB#<jobId>` row, setting `ttl` to `JOB_TTL_SECONDS` from now. */
  putJob(tenantId: string, record: JobRecord): Promise<void>;
  getJob(tenantId: string, jobId: string): Promise<JobRecord | null>;
  /** Patches the given fields (plus `updatedAt`); rejects (ConditionalCheckFailedException) when the row is missing. */
  updateJob(tenantId: string, jobId: string, patch: Partial<Pick<JobRecord, "status" | "counts" | "error" | "textOnly" | "filename">>): Promise<void>;
  /** Every `JOB#` row for the tenant, newest first. */
  listJobs(tenantId: string, limit: number): Promise<JobRecord[]>;
  /** The `SETTINGS` row's stored fields (possibly partial), or null when the tenant never saved any. */
  getSettings(tenantId: string): Promise<Partial<TenantSettings> | null>;
  /** Merges `patch` into the `SETTINGS` row, creating it when missing. */
  updateSettings(tenantId: string, patch: Partial<TenantSettings>): Promise<void>;
}

/** Queues a `JobMessage` for the jobs Lambda to pick up. SQS in production (src/mcp/handler.ts); a fake in tests. */
export interface JobsQueueLike {
  enqueue(message: JobMessage): Promise<void>;
}

export interface ConnectedClient {
  clientId: string;
  name: string;
  scope: string;
  sessions: number;
  firstSeen: string; // ISO
  lastSeen: string; // ISO
}

export interface ClientRegistryLike {
  /** Clients holding at least one live refresh token for this email, grouped by client id, sorted by lastSeen desc. */
  listClients(email: string): Promise<ConnectedClient[]>;
}

export interface VaultStores {
  vault: VaultStoreLike;
  index: IndexStoreLike;
  vectors: VectorStoreLike;
}

export interface Deps {
  /** The vault/index/vector stores for one vault id, memoized per vault for the life of the container. */
  stores(vaultId: string): VaultStores;
  tenants: TenantStoreLike;
  clients: ClientRegistryLike;
  embed: (texts: string[]) => Promise<number[][]>;
  /** Enqueues import/export job messages for the jobs Lambda. */
  jobs: JobsQueueLike;
  /** Clock, for tests; defaults to `() => new Date()`. */
  now?: () => Date;
}
