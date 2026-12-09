// In-memory fakes implementing the mcp/deps.ts interfaces, seeded from a
// plain path->content map. The graph and lexical index are built for real
// (via parseNote/resolveLink/buildLexicalIndex) so the tools under test see
// realistic data, not stubs.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { chunkNote } from "../../src/core/chunks.js";
import { buildLexicalIndex, type LexicalNoteInput } from "../../src/core/lexical.js";
import { resolveLink } from "../../src/core/links.js";
import { parseNote } from "../../src/core/obsidian.js";
import { extractTasks } from "../../src/core/tasks.js";
import type {
  ClientRegistryLike,
  ConnectedClient,
  Deps,
  IndexStoreLike,
  JobsQueueLike,
  TenantRecord,
  TenantSettings,
  TenantStoreLike,
  UsageCounters,
  UsageField,
  VaultObjectKind,
  VaultStoreLike,
  VaultStores,
  VectorStoreLike,
} from "../../src/mcp/deps.js";
import type { AttachmentEntry, Graph, GraphNote, JobMessage, JobRecord, Sidecar, Task, TasksIndex, VaultRecord } from "../../src/core/types.js";

const SEEDED_MODIFIED = "2026-01-01T00:00:00.000Z";

/** Thrown by FakeVaultStore.write on a stale if_match; detected via `"currentEtag" in err`. */
export class PreconditionFailed extends Error {
  currentEtag: string;
  constructor(currentEtag: string) {
    super(`stale if_match; currentEtag=${currentEtag}`);
    this.name = "PreconditionFailed";
    this.currentEtag = currentEtag;
  }
}

/** Thrown to simulate an AWS AccessDenied(Exception) failure. */
export class FakeAccessDenied extends Error {
  override name = "AccessDenied";
}

/** Thrown to simulate move_note's destination-already-exists failure. */
export class FakeDestinationExists extends Error {
  override name = "DestinationExists";
  constructor(path: string) {
    super(`destination already exists: ${path}`);
  }
}

function etagFor(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

interface StoredNote {
  content: string;
  etag: string;
  lastModified: string;
  metadata: Record<string, string>;
}

/** Collects a Readable into a Buffer (mirrors how the real VaultStore's putObject
 * would stream an import/export zip through an S3 multipart upload). */
async function collectReadable(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

interface StoredJobObject {
  body: Buffer;
  contentType: string;
  metadata: Record<string, string>;
  tagging?: string;
}

export class FakeVaultStore implements VaultStoreLike {
  private notes: Map<string, StoredNote>;
  /** Raw job objects (import/export zips), keyed by `${kind}/${name}`. "vault" kind
   * entries here are object-helper writes (e.g. an import's note/attachment writes
   * going through putObject rather than write()); listObjects() also surfaces the
   * seeded `notes` map so existing notes count as vault objects. */
  readonly objects = new Map<string, StoredJobObject>();
  /** Set by a test to force the next matching call to throw a FakeAccessDenied. */
  denyPath: string | null = null;
  /** Set by a test to force the next call touching this exact path to throw this error (e.g. FakeDestinationExists, or an arbitrary AWS failure for UPSTREAM_ERROR tests); consumed once. */
  errorOnPath: { path: string; error: Error } | null = null;
  /** Set by test/app/web-harness.ts to route presignUpload/presignDownload at
   * its own HTTP server instead of the default "https://fake-s3.test/..."
   * placeholder, so a Playwright test can really PUT/GET through them. Null
   * (the default) keeps the placeholder, as every non-web-harness MCP test
   * expects. */
  presignBase: string | null = null;

  constructor(seed: Record<string, string>) {
    this.notes = new Map();
    for (const [path, content] of Object.entries(seed)) {
      this.notes.set(path, { content, etag: etagFor(content), lastModified: "2026-01-01T00:00:00.000Z", metadata: {} });
    }
  }

  private checkDeny(path: string): void {
    if (this.denyPath !== null && this.denyPath === path) {
      throw new FakeAccessDenied("access denied (fake)");
    }
  }

  private checkError(path: string): void {
    if (this.errorOnPath !== null && this.errorOnPath.path === path) {
      const { error } = this.errorOnPath;
      this.errorOnPath = null;
      throw error;
    }
  }

  async list(
    path: string,
  ): Promise<{ folders: string[]; notes: Array<{ path: string; size: number; modified: string }>; attachments: AttachmentEntry[] }> {
    this.checkDeny(path);
    this.checkError(path);
    const prefix = path === "" ? "" : `${path}/`;
    const folders = new Set<string>();
    const notes: Array<{ path: string; size: number; modified: string }> = [];
    const attachments: AttachmentEntry[] = [];

    for (const [notePath, note] of this.notes.entries()) {
      if (!notePath.startsWith(prefix)) continue;
      const rest = notePath.slice(prefix.length);
      if (rest.length === 0) continue;
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        notes.push({ path: notePath, size: Buffer.byteLength(note.content, "utf8"), modified: "2026-01-01T00:00:00.000Z" });
      } else {
        folders.add(rest.slice(0, slashIdx));
      }
    }

    // Non-".md" objects written through putObject("vault", ...) -- e.g. attachments --
    // never land in the `notes` map (see putObject's comment), so they're surfaced here
    // from `objects` instead, mirroring the real VaultStore.list splitting keys at the
    // folder boundary the same way it does for notes above.
    for (const [key, obj] of this.objects.entries()) {
      if (!key.startsWith("vault/")) continue;
      const objectPath = key.slice("vault/".length);
      if (objectPath.endsWith(".md") || objectPath.endsWith("/")) continue;
      if (!objectPath.startsWith(prefix)) continue;
      const rest = objectPath.slice(prefix.length);
      if (rest.length === 0) continue;
      const slashIdx = rest.indexOf("/");
      if (slashIdx === -1) {
        attachments.push({ path: objectPath, size: obj.body.length, modified: SEEDED_MODIFIED });
      } else {
        folders.add(rest.slice(0, slashIdx));
      }
    }

    return {
      folders: Array.from(folders).sort(),
      notes: notes.sort((a, b) => a.path.localeCompare(b.path)),
      attachments: attachments.sort((a, b) => a.path.localeCompare(b.path)),
    };
  }

  async read(
    path: string,
  ): Promise<{ content: string; etag: string; size: number; lastModified: string; metadata: Record<string, string> } | null> {
    this.checkDeny(path);
    this.checkError(path);
    const note = this.notes.get(path);
    return note
      ? {
          content: note.content,
          etag: note.etag,
          size: Buffer.byteLength(note.content, "utf8"),
          lastModified: note.lastModified,
          metadata: note.metadata,
        }
      : null;
  }

  async write(path: string, content: string, ifMatch?: string, metadata?: Record<string, string>): Promise<{ etag: string }> {
    this.checkDeny(path);
    this.checkError(path);
    const existing = this.notes.get(path);
    if (ifMatch !== undefined && existing !== undefined && existing.etag !== ifMatch) {
      throw new PreconditionFailed(existing.etag);
    }
    const etag = etagFor(content);
    // A write with no metadata argument REPLACES any existing metadata with
    // {} (mirroring S3 PutObject, which always sends the whole object): this
    // is how write_note's source_modified gets cleared by a plain rewrite.
    this.notes.set(path, { content, etag, lastModified: new Date().toISOString(), metadata: metadata ?? {} });
    return { etag };
  }

  /** Test helper: set an existing note's metadata (e.g. "source-modified"). No-op if the note does not exist. */
  setMetadata(path: string, metadata: Record<string, string>): void {
    const existing = this.notes.get(path);
    if (!existing) return;
    this.notes.set(path, { ...existing, metadata });
  }

  async delete(path: string): Promise<void> {
    this.checkDeny(path);
    this.checkError(path);
    this.notes.delete(path);
    // The real VaultStore deletes by S3 key regardless of kind -- a note and
    // an attachment share the same "vault/" keyspace there. Mirror that here
    // so delete_attachment's vault.delete(path) also removes an object
    // written through putObject("vault", path, ...), not just a note.
    this.objects.delete(`vault/${path}`);
  }

  async move(from: string, to: string): Promise<void> {
    this.checkDeny(from);
    this.checkError(from);
    this.checkError(to);
    // The real store copies then deletes by S3 key, whatever the kind: an
    // attachment written through putObject("vault", ...) moves the same way.
    const object = this.objects.get(`vault/${from}`);
    if (object) {
      this.objects.delete(`vault/${from}`);
      this.objects.set(`vault/${to}`, object);
    }
    const note = this.notes.get(from);
    if (!note) return;
    this.notes.delete(from);
    this.notes.set(to, note);
  }

  async head(path: string): Promise<{ etag: string } | null> {
    this.checkDeny(path);
    const note = this.notes.get(path);
    return note ? { etag: note.etag } : null;
  }

  async exists(path: string): Promise<boolean> {
    return this.notes.has(path);
  }

  async putObject(
    kind: VaultObjectKind,
    name: string,
    body: Buffer | Readable,
    contentType: string,
    metadata: Record<string, string> = {},
    opts?: { tagging?: string },
  ): Promise<{ etag: string }> {
    const buffer = Buffer.isBuffer(body) ? body : await collectReadable(body);
    // The real VaultStore's object helpers and its note read/write/list share
    // one S3 keyspace (src/aws/vault-store.ts's key()/objectKey() both build
    // "tenants/<t>/vaults/<v>/vault/<path>") — a "vault" kind .md write there
    // is immediately visible to list_directory/read_note. Mirror that here:
    // land a .md write in the `notes` map too (attachments are never
    // mirrored — list()/list_directory only ever surfaces .md paths as
    // notes, in the fake and the real store alike, so there's nothing to
    // gain, and content.toString("utf8") would corrupt binary bytes), so an
    // import_commit's unpacked notes are visible to the web app's folder
    // tree (test/app/web-harness.ts's Playwright import flow), not just to
    // a later listObjects()/getObjectStream() export read.
    if (kind === "vault" && name.toLowerCase().endsWith(".md")) {
      const content = buffer.toString("utf8");
      this.notes.set(name, { content, etag: etagFor(content), lastModified: new Date().toISOString(), metadata });
    }
    const key = `${kind}/${name}`;
    this.objects.set(key, { body: buffer, contentType, metadata, tagging: opts?.tagging });
    return { etag: etagFor(buffer.toString("base64")) };
  }

  async getObjectStream(
    kind: VaultObjectKind,
    name: string,
  ): Promise<{ body: Readable; contentType: string | null; size: number; lastModified: string; metadata: Record<string, string> } | null> {
    const obj = this.objects.get(`${kind}/${name}`);
    if (obj) {
      return {
        body: Readable.from(obj.body),
        contentType: obj.contentType,
        size: obj.body.length,
        lastModified: new Date().toISOString(),
        metadata: obj.metadata,
      };
    }
    // A "vault" kind read that isn't in the objects map falls back to the
    // constructor-seeded/written notes map (listObjects() already does this
    // — see its own comment) so exportVault's getObjectStream("vault", path)
    // reads real seeded content, not just whatever an import wrote through
    // putObject("vault", ...).
    if (kind === "vault") {
      const note = this.notes.get(name);
      if (note) {
        return {
          body: Readable.from(Buffer.from(note.content, "utf8")),
          contentType: "text/markdown; charset=utf-8",
          size: Buffer.byteLength(note.content, "utf8"),
          lastModified: note.lastModified,
          metadata: note.metadata,
        };
      }
    }
    return null;
  }

  async headObject(kind: VaultObjectKind, name: string): Promise<{ size: number; etag: string } | null> {
    const obj = this.objects.get(`${kind}/${name}`);
    if (obj) return { size: obj.body.length, etag: etagFor(obj.body.toString("base64")) };
    // Like getObjectStream above: the real store HEADs a note's key just the same, so a
    // "vault" kind HEAD falls back to the seeded/written notes map.
    if (kind === "vault") {
      const note = this.notes.get(name);
      if (note) return { size: Buffer.byteLength(note.content, "utf8"), etag: note.etag };
    }
    return null;
  }

  /** Every "vault" kind object written through putObject, plus every seeded/written note
   * (notes count as vault objects with content type text/markdown). A path present in
   * both (every .md putObject also lands in the notes map — see putObject's comment)
   * is counted once, from the notes map, since the two are otherwise identical. */
  async listObjects(): Promise<Array<{ path: string; size: number; lastModified: string; etag: string }>> {
    const results = new Map<string, { path: string; size: number; lastModified: string; etag: string }>();
    for (const [path, note] of this.notes.entries()) {
      results.set(path, { path, size: Buffer.byteLength(note.content, "utf8"), lastModified: note.lastModified, etag: note.etag });
    }
    for (const [key, obj] of this.objects.entries()) {
      if (!key.startsWith("vault/")) continue;
      const path = key.slice("vault/".length);
      if (results.has(path)) continue;
      results.set(path, {
        path,
        size: obj.body.length,
        lastModified: new Date().toISOString(),
        etag: etagFor(obj.body.toString("base64")),
      });
    }
    return Array.from(results.values());
  }

  async tagEphemeral(kind: VaultObjectKind, name: string): Promise<void> {
    const obj = this.objects.get(`${kind}/${name}`);
    if (obj) obj.tagging = "ephemeral=true";
  }

  private presignedUrl(kind: VaultObjectKind, name: string): string {
    return this.presignBase ? `${this.presignBase}/${kind}/${name}` : `https://fake-s3.test/${kind}/${name}?sig=1`;
  }

  async presignUpload(kind: VaultObjectKind, name: string, _contentType: string, seconds: number): Promise<{ url: string; expiresAt: string }> {
    return { url: this.presignedUrl(kind, name), expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
  }

  /** Every presignDownload call's arguments, newest last (attachments: the response overrides). */
  readonly presignDownloadCalls: Array<{ kind: VaultObjectKind; name: string; seconds: number; overrides?: { contentType?: string; disposition?: string } }> = [];

  async presignDownload(
    kind: VaultObjectKind,
    name: string,
    seconds: number,
    overrides?: { contentType?: string; disposition?: string },
  ): Promise<{ url: string; expiresAt: string }> {
    this.presignDownloadCalls.push({ kind, name, seconds, ...(overrides !== undefined ? { overrides } : {}) });
    return { url: this.presignedUrl(kind, name), expiresAt: new Date(Date.now() + seconds * 1000).toISOString() };
  }

  async presignPost(
    kind: "vault",
    name: string,
    contentType: string,
    _maxBytes: number,
    seconds: number,
  ): Promise<{ url: string; fields: Record<string, string>; expiresAt: string }> {
    const key = name;
    return {
      url: `${this.presignBase ?? "https://fake-s3.test"}/post/${kind}/${name}`,
      fields: { key, "Content-Type": contentType, policy: "fake" },
      expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
    };
  }

  /** Test helper: current seed as a plain map, for building the graph/lexical index. */
  entries(): Array<[string, string]> {
    return Array.from(this.notes.entries()).map(([path, note]) => [path, note.content]);
  }
}

function buildGraph(seed: Record<string, string>): Graph {
  const parsedByPath = new Map<string, ReturnType<typeof parseNote>>();
  for (const [path, content] of Object.entries(seed)) {
    parsedByPath.set(path, parseNote(path, content));
  }

  // First pass: build GraphNote entries with unresolved outlinks so
  // resolveLink has the full note set (titles/aliases) to match against.
  const notes: Record<string, GraphNote> = {};
  for (const [path, parsed] of parsedByPath.entries()) {
    const content = seed[path];
    const tasks = extractTasks(parsed.body, parsed.headings);
    notes[path] = {
      path,
      title: parsed.title,
      aliases: parsed.aliases,
      tags: parsed.tags,
      headings: parsed.headings.map((h) => h.text),
      outlinks: parsed.links,
      size: Buffer.byteLength(content, "utf8"),
      modified: SEEDED_MODIFIED,
      sourceModified: null,
      openTasks: tasks.filter((t) => !t.done).length,
      doneTasks: tasks.filter((t) => t.done).length,
    };
  }

  // Second pass: resolve every outlink now that `notes` is complete.
  for (const note of Object.values(notes)) {
    note.outlinks = note.outlinks.map((link) => ({
      ...link,
      resolved: resolveLink(link.target, notes, { fromPath: note.path, heading: link.heading }),
    }));
  }

  return { version: 1, notes };
}

function buildTasksIndex(seed: Record<string, string>): TasksIndex {
  const notes: Record<string, Task[]> = {};
  for (const [path, content] of Object.entries(seed)) {
    const parsed = parseNote(path, content);
    const tasks = extractTasks(parsed.body, parsed.headings);
    if (tasks.length > 0) notes[path] = tasks;
  }
  return { version: 1, notes };
}

function buildLexical(seed: Record<string, string>) {
  const inputs: LexicalNoteInput[] = Object.entries(seed).map(([path, content]) => {
    const parsed = parseNote(path, content);
    return {
      path,
      title: parsed.title,
      aliases: parsed.aliases,
      tags: parsed.tags,
      headings: parsed.headings.map((h) => h.text),
      body: parsed.body,
    };
  });
  return buildLexicalIndex(inputs);
}

export class FakeIndexStore implements IndexStoreLike {
  private graph: Graph;
  private lexical: ReturnType<typeof buildLexicalIndex>;
  private tasks: TasksIndex;
  /** Per-note etag the "indexer" recorded: the seeded content's etag, exactly as the real
   * indexer stores the S3 ETag it indexed. The index never changes after construction, so a
   * write_note through the tools leaves these stale — which is what get_index_status detects. */
  private readonly sidecarEtags: Map<string, string>;
  etag: string | null = "graph-etag-1";
  tasksEtag: string | null = "tasks-etag-1";
  headCalls = 0;
  tasksLoads = 0;
  /** Set by a test to force loadGraph/loadLexical to throw, simulating an unreachable index (INDEX_UNAVAILABLE). */
  failLoad: Error | null = null;

  constructor(seed: Record<string, string>) {
    this.graph = buildGraph(seed);
    this.lexical = buildLexical(seed);
    this.tasks = buildTasksIndex(seed);
    this.sidecarEtags = new Map(Object.entries(seed).map(([path, content]) => [path, etagFor(content)]));
  }

  async loadGraph(): Promise<{ graph: Graph; etag: string | null }> {
    if (this.failLoad) throw this.failLoad;
    return { graph: this.graph, etag: this.etag };
  }

  async loadLexical(): Promise<{ index: ReturnType<typeof buildLexicalIndex> | null; etag: string | null }> {
    if (this.failLoad) throw this.failLoad;
    return { index: this.lexical, etag: this.etag };
  }

  async headGraphEtag(): Promise<string | null> {
    this.headCalls += 1;
    return this.etag;
  }

  async loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }> {
    this.tasksLoads += 1;
    if (this.failLoad) throw this.failLoad;
    return { index: this.tasks, etag: this.tasksEtag };
  }

  async headTasksEtag(): Promise<string | null> {
    return this.tasksEtag;
  }

  /** Test helper: replace (or, with null, remove) a note's tasks and bump the tasks etag so getTasksView reloads. */
  setTasks(path: string, tasks: Task[] | null): void {
    if (tasks === null || tasks.length === 0) delete this.tasks.notes[path];
    else this.tasks.notes[path] = tasks;
    this.tasksEtag = `tasks-etag-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  /** Test helper: shallow-merge `patch` into a graph note (deleting keys whose patch value is `undefined`,
   * to simulate defaulting older fields back off) and bump the graph etag so getVaultView reloads. */
  setGraphNote(path: string, patch: Partial<GraphNote>): void {
    const existing = this.graph.notes[path];
    if (!existing) return;
    const merged: GraphNote = { ...existing, ...patch };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete (merged as unknown as Record<string, unknown>)[key];
    }
    this.graph.notes[path] = merged;
    this.etag = `graph-etag-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  async getSidecar(path: string): Promise<Sidecar | null> {
    const note = this.graph.notes[path];
    if (!note) return null;
    return {
      path,
      etag: this.sidecarEtags.get(path) ?? this.etag ?? "unknown",
      title: note.title,
      aliases: note.aliases,
      tags: note.tags,
      frontmatter: {},
      headings: [],
      outlinks: note.outlinks,
      attachments: [],
      chunks: [],
      indexedAt: "2026-01-01T00:00:00.000Z",
    };
  }
}

export interface FakeVectorMatch {
  id: string;
  score: number;
  metadata: { path: string; headingPath: string; tags: string[]; excerpt: string };
}

export class FakeVectorStore implements VectorStoreLike {
  /** Set by a test to force the next query() call to throw this error (e.g. for an UPSTREAM_ERROR/s3vectors test); consumed once. */
  failNext: Error | null = null;

  constructor(private matches: FakeVectorMatch[]) {}

  async query(_vector: number[], topK: number): Promise<FakeVectorMatch[]> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    return this.matches.slice(0, topK);
  }
}

export class FakeTenantStore implements TenantStoreLike {
  readonly tenants = new Map<string, TenantRecord>();
  readonly usage = new Map<string, UsageCounters>(); // `${tenantId}#${month}`
  readonly rates = new Map<string, number>(); // `${tenantId}#${clientKey}#${window}`
  /** Every `VAULT#` row, by tenant; a test can mutate this directly (e.g. `.set(tenantId, [])`). */
  readonly vaults = new Map<string, VaultRecord[]>();
  /** Every `JOB#` row, by tenant then jobId. */
  readonly jobs = new Map<string, Map<string, JobRecord>>();
  /** The `SETTINGS` row, by tenant. */
  readonly settings = new Map<string, Partial<TenantSettings>>();
  /** Set by a test to make the next call throw (metering must fail open); consumed once. */
  failNext: Error | null = null;
  /** Set by a test to make the next incrementUsage call throw (metering must fail open even after the decision ran); consumed once. */
  failUsageIncrement: Error | null = null;

  private maybeFail(): void {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
  }

  setTenant(tenantId: string, patch: Partial<Omit<TenantRecord, "tenantId">>): void {
    const now = "2026-10-02T00:00:00.000Z";
    const existing = this.tenants.get(tenantId);
    this.tenants.set(tenantId, {
      tenantId,
      plan: "free",
      unmetered: false,
      overrides: {},
      email: null,
      createdAt: now,
      updatedAt: now,
      defaultVaultId: null,
      ...existing,
      ...patch,
    });
  }

  /** Test helper: add (or replace, matched by vaultId) one VAULT# row for a tenant, keeping the real store's name sort. */
  setVault(tenantId: string, record: VaultRecord): void {
    const existing = this.vaults.get(tenantId) ?? [];
    const next = [...existing.filter((v) => v.vaultId !== record.vaultId), record].sort((a, b) => a.name.localeCompare(b.name));
    this.vaults.set(tenantId, next);
  }

  setUsage(tenantId: string, month: string, counters: Partial<UsageCounters>): void {
    this.usage.set(`${tenantId}#${month}`, { agentOperations: 0, semanticSearches: 0, egressBytes: 0, ...counters });
  }

  async getTenant(tenantId: string): Promise<TenantRecord | null> {
    this.maybeFail();
    return this.tenants.get(tenantId) ?? null;
  }

  async getUsage(tenantId: string, month: string): Promise<UsageCounters> {
    this.maybeFail();
    return { agentOperations: 0, semanticSearches: 0, egressBytes: 0, ...(this.usage.get(`${tenantId}#${month}`) ?? {}) };
  }

  // Deliberately no `await` before the read-modify-write below: real DynamoDB's
  // per-attribute `ADD` is atomic regardless of concurrent calls to other fields
  // on the same item (meter() runs several field increments via Promise.all),
  // and this fake must not race when it does the same. An `await` here would
  // yield to the microtask queue between the read and the write, letting two
  // concurrent increments to different fields on the same tenant#month clobber
  // each other.
  async incrementUsage(tenantId: string, month: string, field: UsageField, by = 1): Promise<UsageCounters> {
    this.maybeFail();
    if (this.failUsageIncrement) {
      const err = this.failUsageIncrement;
      this.failUsageIncrement = null;
      throw err;
    }
    const key = `${tenantId}#${month}`;
    const current = { agentOperations: 0, semanticSearches: 0, egressBytes: 0, ...(this.usage.get(key) ?? {}) };
    const next = { ...current, [field]: current[field] + by };
    this.usage.set(`${tenantId}#${month}`, next);
    return next;
  }

  async incrementRate(tenantId: string, clientKey: string, window: string, _ttlSeconds: number): Promise<number> {
    this.maybeFail();
    const key = `${tenantId}#${clientKey}#${window}`;
    const next = (this.rates.get(key) ?? 0) + 1;
    this.rates.set(key, next);
    return next;
  }

  async listVaults(tenantId: string): Promise<VaultRecord[]> {
    this.maybeFail();
    return [...(this.vaults.get(tenantId) ?? [])];
  }

  async putVault(tenantId: string, record: VaultRecord): Promise<void> {
    this.maybeFail();
    this.setVault(tenantId, record);
  }

  /** Mirrors the real store's ConditionExpression: rejects when the tenant has no META row. */
  async setDefaultVault(tenantId: string, vaultId: string): Promise<void> {
    this.maybeFail();
    const existing = this.tenants.get(tenantId);
    if (!existing) throw Object.assign(new Error("ConditionalCheckFailedException"), { name: "ConditionalCheckFailedException" });
    this.tenants.set(tenantId, { ...existing, defaultVaultId: vaultId, updatedAt: new Date().toISOString() });
  }

  async getSettings(tenantId: string): Promise<Partial<TenantSettings> | null> {
    this.maybeFail();
    const row = this.settings.get(tenantId);
    return row ? { ...row } : null;
  }

  async updateSettings(tenantId: string, patch: Partial<TenantSettings>): Promise<void> {
    this.maybeFail();
    this.settings.set(tenantId, { ...this.settings.get(tenantId), ...patch });
  }

  async putJob(tenantId: string, record: JobRecord): Promise<void> {
    this.maybeFail();
    const byId = this.jobs.get(tenantId) ?? new Map<string, JobRecord>();
    byId.set(record.jobId, { ...record });
    this.jobs.set(tenantId, byId);
  }

  async getJob(tenantId: string, jobId: string): Promise<JobRecord | null> {
    this.maybeFail();
    const job = this.jobs.get(tenantId)?.get(jobId);
    return job ? { ...job } : null;
  }

  /** Mirrors the real store's ConditionExpression: rejects (ConditionalCheckFailedException) when the row is missing. */
  async updateJob(
    tenantId: string,
    jobId: string,
    patch: Partial<Pick<JobRecord, "status" | "counts" | "error" | "textOnly" | "filename">>,
  ): Promise<void> {
    this.maybeFail();
    const existing = this.jobs.get(tenantId)?.get(jobId);
    if (!existing) throw Object.assign(new Error("ConditionalCheckFailedException"), { name: "ConditionalCheckFailedException" });
    const updated: JobRecord = { ...existing, ...patch, updatedAt: new Date().toISOString() };
    this.jobs.get(tenantId)!.set(jobId, updated);
  }

  /** Newest first by jobId (the sortable timestamp prefix), honouring `limit`. */
  async listJobs(tenantId: string, limit: number): Promise<JobRecord[]> {
    this.maybeFail();
    const byId = this.jobs.get(tenantId);
    if (!byId) return [];
    return Array.from(byId.values())
      .sort((a, b) => (a.jobId < b.jobId ? 1 : a.jobId > b.jobId ? -1 : 0))
      .slice(0, limit)
      .map((job) => ({ ...job }));
  }
}

/** Records every enqueued `JobMessage` instead of sending anywhere. */
export class FakeJobsQueue implements JobsQueueLike {
  readonly messages: JobMessage[] = [];
  async enqueue(message: JobMessage): Promise<void> {
    this.messages.push(message);
  }
}

export class FakeClientRegistry implements ClientRegistryLike {
  private readonly byEmail = new Map<string, ConnectedClient[]>();
  /** Set by a test to force the next listClients call to throw (consumed once). */
  failNext: Error | null = null;
  set(email: string, clients: ConnectedClient[]): void {
    this.byEmail.set(email, clients);
  }
  async listClients(email: string): Promise<ConnectedClient[]> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    return [...(this.byEmail.get(email) ?? [])];
  }
}

/**
 * A vector match whose id is the real deterministic chunk id of the chunk
 * under `heading` (null = the preamble chunk) in `content`, as the indexer
 * would have stored it; metadata mirrors what the indexer writes.
 */
export function chunkMatch(path: string, content: string, heading: string | null, score: number): FakeVectorMatch {
  const chunk = chunkNote(parseNote(path, content)).find((c) => c.heading === heading);
  if (!chunk) throw new Error(`no chunk with heading ${String(heading)} in ${path}`);
  return {
    id: chunk.id,
    score,
    metadata: { path, headingPath: chunk.headingPath, tags: [], excerpt: chunk.text.slice(0, 200) },
  };
}

/** Every .md file under sample-vault/ as a path->content seed map. */
export function sampleVaultSeed(): Record<string, string> {
  const root = fileURLToPath(new URL("../../sample-vault/", import.meta.url));
  const seed: Record<string, string> = {};
  for (const rel of readdirSync(root, { recursive: true }) as string[]) {
    if (!rel.endsWith(".md")) continue;
    seed[rel.split(sep).join("/")] = readFileSync(join(root, rel), "utf8");
  }
  return seed;
}

export interface FakeDeps {
  deps: Deps;
  /** The default vault's ("vault-1") stores — what every pre-M3A test wrote against. */
  vault: FakeVaultStore;
  index: FakeIndexStore;
  vectors: FakeVectorStore;
  tenants: FakeTenantStore;
  clients: FakeClientRegistry;
  jobs: FakeJobsQueue;
  /** Stores for any vault id other than "vault-1", memoized on first `deps.stores(vaultId)` call. */
  extraStores: Map<string, VaultStores>;
}

/** Builds a full Deps implementation (and handles to its pieces) from a seeded path->content map.
 * Seeds `tenant-1` as pro + unmetered, with one vault ("vault-1", named "Main") as its default,
 * so every existing tools test keeps passing unchanged once vaults are wired in. */
export function createFakeDeps(
  seed: Record<string, string>,
  vectorMatches: FakeVectorMatch[] = [],
  options: { now?: () => Date } = {},
): FakeDeps {
  const DEFAULT_VAULT_ID = "vault-1";
  const vault = new FakeVaultStore(seed);
  const index = new FakeIndexStore(seed);
  const vectors = new FakeVectorStore(vectorMatches);
  const tenants = new FakeTenantStore();
  tenants.setVault("tenant-1", { vaultId: DEFAULT_VAULT_ID, name: "Main", createdAt: SEEDED_MODIFIED, updatedAt: SEEDED_MODIFIED });
  tenants.setTenant("tenant-1", { plan: "pro", unmetered: true, defaultVaultId: DEFAULT_VAULT_ID });
  const clients = new FakeClientRegistry();
  const jobs = new FakeJobsQueue();

  const extraStores = new Map<string, VaultStores>();

  const deps: Deps = {
    stores(vaultId: string): VaultStores {
      if (vaultId === DEFAULT_VAULT_ID) return { vault, index, vectors };
      let s = extraStores.get(vaultId);
      if (!s) {
        s = { vault: new FakeVaultStore({}), index: new FakeIndexStore({}), vectors: new FakeVectorStore([]) };
        extraStores.set(vaultId, s);
      }
      return s;
    },
    tenants,
    clients,
    jobs,
    now: options.now,
    embed: async (texts: string[]) => texts.map((t) => [t.length, t.length % 7, 1]),
  };

  return { deps, vault, index, vectors, tenants, clients, jobs, extraStores };
}
