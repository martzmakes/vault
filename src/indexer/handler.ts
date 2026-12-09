// Indexer Lambda: consumes S3 object-change notifications (wrapped in SQS
// records) for `tenants/{tenantId}/vaults/{vaultId}/vault/*.md` keys and turns each change
// into a sidecar (per-note metadata + chunk manifest), an update to the
// tenant's link graph, an update to the tenant's lexical (MiniSearch) index,
// an update to the tenant's tasks index, new/changed vectors in S3 Vectors,
// a `note.changed` webhook event, and (when configured) an owner nudge
// (src/indexer/nudge.ts).
//
// Schema backfill: the sidecar's `schemaVersion` records which fields have
// been filled in. A note is reprocessed (graph/tasks recomputed, sidecar
// restamped) whenever `schemaVersion` is not `CURRENT_SIDECAR_SCHEMA`, even
// if the object's etag is unchanged -- but chunk hashes are unchanged too in
// that case, so `diffChunks` finds nothing to embed and no Bedrock call is
// made.
//
// Structural typing: `IndexerDeps` only names the methods this module
// actually calls on the real AWS-backed classes (src/aws/vault-store.ts,
// index-store.ts, vectors.ts), so tests can inject plain-object fakes
// without extending or mocking those classes.
import type { SQSBatchResponse, SQSEvent, SQSHandler, SQSRecord } from "aws-lambda";
import type MiniSearch from "minisearch";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { embedTexts } from "../aws/bedrock.js";
import { IndexStore } from "../aws/index-store.js";
import { VaultStore } from "../aws/vault-store.js";
import { VectorStore, type VectorItem } from "../aws/vectors.js";
import { chunkNote } from "../core/chunks.js";
import {
  buildLexicalIndex,
  removeNoteFromLexical,
  upsertNoteInLexical,
  type LexicalNoteInput,
} from "../core/lexical.js";
import { resolveLink } from "../core/links.js";
import { parseNote } from "../core/obsidian.js";
import { extractTasks } from "../core/tasks.js";
import { CURRENT_SIDECAR_SCHEMA } from "../core/types.js";
import type { Chunk, Graph, NoteChangedPayload, ParsedNote, Sidecar, Task, TasksIndex } from "../core/types.js";
import { publishNoteChanged } from "../mcp/events.js";
import { defaultNudger, trailingTenant, type NoteChange, type Nudger } from "./nudge.js";

// ---------------------------------------------------------------------------
// Deps
// ---------------------------------------------------------------------------

/** The subset of IndexStore's API the indexer needs, named explicitly so
 * tests can supply an in-memory fake without implementing headGraphEtag. */
export interface IndexerIndexStore {
  getSidecar(path: string): Promise<Sidecar | null>;
  putSidecar(sidecar: Sidecar): Promise<void>;
  deleteSidecar(path: string): Promise<void>;
  loadGraph(): Promise<{ graph: Graph; etag: string | null }>;
  saveGraph(graph: Graph, ifMatch: string | null): Promise<string>;
  loadLexical(): Promise<{ index: MiniSearch<LexicalNoteInput> | null; etag: string | null }>;
  saveLexical(index: MiniSearch<LexicalNoteInput>, ifMatch: string | null): Promise<string>;
  loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }>;
  saveTasks(index: TasksIndex, ifMatch: string | null): Promise<string>;
  withRetry<T>(fn: (attempt: number) => Promise<T>, attempts?: number): Promise<T>;
}

export interface IndexerDeps {
  vault: Pick<VaultStore, "read" | "exists">;
  index: IndexerIndexStore;
  vectors: Pick<VectorStore, "put" | "delete">;
  embed: (texts: string[]) => Promise<number[][]>;
  publish: (tenantId: string, payload: NoteChangedPayload) => Promise<void>;
  /** Owner nudge for a created or updated note (src/indexer/nudge.ts). Absent means off. */
  nudge?: (tenantId: string, change: NoteChange) => Promise<void>;
}

/** Identifies which tenant and vault a note operation is scoped to. */
export type IndexScope = { tenantId: string; vaultId: string };

/** Builds the real AWS-backed deps for a tenant's vault. */
export function defaultDeps(tenantId: string, vaultId: string): IndexerDeps {
  const bedrock = new BedrockRuntimeClient({});
  return {
    vault: new VaultStore(tenantId, vaultId),
    index: new IndexStore(tenantId, vaultId),
    vectors: new VectorStore(tenantId, vaultId),
    embed: (texts) => embedTexts(texts, bedrock),
    publish: publishNoteChanged,
    nudge: (id, change) => defaultNudger().noteChanged(id, change),
  };
}

// ---------------------------------------------------------------------------
// Excerpts
// ---------------------------------------------------------------------------

const EXCERPT_CHARS = 300;

/**
 * The first 300 *code points* of a chunk. `String.prototype.slice` counts
 * UTF-16 units, so slicing a string at an emoji boundary leaves a lone high
 * surrogate; serialised to JSON that is invalid UTF-8, and S3 Vectors rejects
 * the whole PutVectors call with a SerializationException. Every note in the
 * 2026-10-02 dead-letter queue had exactly one such excerpt.
 */
export function excerptOf(text: string): string {
  return Array.from(text).slice(0, EXCERPT_CHARS).join("");
}

// ---------------------------------------------------------------------------
// Chunk diffing
// ---------------------------------------------------------------------------

/**
 * Compare freshly computed chunks against the previous sidecar's chunk
 * manifest. A chunk needs (re-)embedding whenever the old sidecar has no
 * entry with the SAME id and SAME hash — this covers genuinely new content
 * as well as a moved heading (same hash, different id): since vectors are
 * never read back out of S3 Vectors, we can't cheaply detect "this hash
 * already has a vector somewhere else" and reuse it, so we keep this simple
 * and just re-embed. A chunk id present in the old sidecar but absent from
 * the new chunk list has its vector deleted.
 */
function diffChunks(
  newChunks: Chunk[],
  oldChunks: Sidecar["chunks"],
): { toEmbed: Chunk[]; toDeleteIds: string[] } {
  const oldHashById = new Map(oldChunks.map((c) => [c.id, c.hash]));
  const newIds = new Set(newChunks.map((c) => c.id));

  const toEmbed = newChunks.filter((c) => oldHashById.get(c.id) !== c.hash);
  const toDeleteIds = oldChunks.filter((c) => !newIds.has(c.id)).map((c) => c.id);

  return { toEmbed, toDeleteIds };
}

async function embedAndPutChunks(
  deps: IndexerDeps,
  path: string,
  note: ParsedNote,
  toEmbed: Chunk[],
): Promise<void> {
  if (toEmbed.length === 0) return;

  const vectors = await deps.embed(toEmbed.map((c) => c.text));
  const items: VectorItem[] = toEmbed.map((c, i) => ({
    id: c.id,
    vector: vectors[i],
    metadata: {
      path,
      headingPath: c.headingPath,
      tags: note.tags,
      excerpt: excerptOf(c.text),
    },
  }));
  await deps.vectors.put(items);
}

// ---------------------------------------------------------------------------
// Graph updates
// ---------------------------------------------------------------------------

function stemOf(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

/** True when `target` could resolve to the note at `path` (exact path, path
 * without `.md`, basename, or one of the note's aliases), i.e. when adding or
 * changing that note can change what `target` resolves to. */
function targetCouldMatch(target: string, path: string, aliases: string[]): boolean {
  const targetNoExt = target.endsWith(".md") ? target.slice(0, -3) : target;
  const pathNoExt = path.endsWith(".md") ? path.slice(0, -3) : path;
  if (targetNoExt === pathNoExt || targetNoExt === stemOf(path)) return true;
  const lower = target.toLowerCase();
  return aliases.some((alias) => alias.toLowerCase() === lower);
}

/**
 * Re-resolve other notes' outlinks after `changedPath` was inserted, updated
 * or removed. A link is re-resolved when:
 * - it is unresolved (the changed note may now satisfy it);
 * - it resolves to a path that is no longer in the graph (the changed note
 *   was deleted or moved away; it may now resolve to a basename or alias
 *   elsewhere, e.g. the note's new location after a move);
 * - it resolves to the changed note itself (its aliases may have changed);
 * - its target could match the changed note (a new note can win the
 *   exact-path or shortest-path tie-break over the current resolution).
 * Every other link is left untouched, so an upsert stays O(links) rather
 * than O(links x notes).
 */
function reResolveOtherLinks(graph: Graph, changedPath: string, changedAliases: string[]): void {
  for (const [otherPath, otherNote] of Object.entries(graph.notes)) {
    if (otherPath === changedPath) continue;
    otherNote.outlinks = otherNote.outlinks.map((link) => {
      const stale =
        link.resolved === null ||
        link.resolved === changedPath ||
        graph.notes[link.resolved] === undefined ||
        targetCouldMatch(link.target, changedPath, changedAliases);
      return stale
        ? { ...link, resolved: resolveLink(link.target, graph.notes, { fromPath: otherPath, heading: link.heading }) }
        : link;
    });
  }
}

async function updateGraphForUpsert(
  deps: IndexerDeps,
  path: string,
  note: ParsedNote,
  object: { size: number; lastModified: string; metadata: Record<string, string> },
  tasks: Task[],
): Promise<void> {
  await deps.index.withRetry(async () => {
    const { graph, etag } = await deps.index.loadGraph();

    graph.notes[path] = {
      path,
      title: note.title,
      aliases: note.aliases,
      tags: note.tags,
      headings: note.headings.map((h) => h.text),
      outlinks: [],
      size: object.size,
      modified: object.lastModified,
      sourceModified: object.metadata["source-modified"] ?? null,
      openTasks: tasks.filter((t) => !t.done).length,
      doneTasks: tasks.filter((t) => t.done).length,
    };
    // Resolve this note's own outlinks AFTER inserting it, so a wikilink to
    // itself or one of its own aliases resolves correctly.
    graph.notes[path].outlinks = note.links.map((link) => ({
      ...link,
      resolved: resolveLink(link.target, graph.notes, { fromPath: path, heading: link.heading }),
    }));

    reResolveOtherLinks(graph, path, note.aliases);

    await deps.index.saveGraph(graph, etag);
  });
}

async function updateGraphForDelete(deps: IndexerDeps, path: string): Promise<void> {
  await deps.index.withRetry(async () => {
    const { graph, etag } = await deps.index.loadGraph();

    const removedAliases = graph.notes[path]?.aliases ?? [];
    delete graph.notes[path];
    // Links that pointed at the removed note are re-resolved against the
    // remaining notes rather than nulled: after a move (CopyObject then
    // DeleteObject) `[[Godot]]` must resolve by basename to the new path.
    reResolveOtherLinks(graph, path, removedAliases);

    await deps.index.saveGraph(graph, etag);
  });
}

// ---------------------------------------------------------------------------
// Lexical updates
// ---------------------------------------------------------------------------

async function updateLexicalForUpsert(deps: IndexerDeps, path: string, note: ParsedNote): Promise<void> {
  await deps.index.withRetry(async () => {
    const { index: loaded, etag } = await deps.index.loadLexical();
    const lexical = loaded ?? buildLexicalIndex([]);

    upsertNoteInLexical(lexical, {
      path,
      title: note.title,
      aliases: note.aliases,
      tags: note.tags,
      headings: note.headings.map((h) => h.text),
      body: note.body,
    });

    await deps.index.saveLexical(lexical, etag);
  });
}

async function updateLexicalForDelete(deps: IndexerDeps, path: string): Promise<void> {
  await deps.index.withRetry(async () => {
    const { index: lexical, etag } = await deps.index.loadLexical();
    if (!lexical) return; // nothing to remove from an index that doesn't exist yet
    removeNoteFromLexical(lexical, path);
    await deps.index.saveLexical(lexical, etag);
  });
}

// ---------------------------------------------------------------------------
// Tasks index updates
// ---------------------------------------------------------------------------

async function updateTasksForUpsert(deps: IndexerDeps, path: string, tasks: Task[]): Promise<void> {
  await deps.index.withRetry(async () => {
    const { index: loaded, etag } = await deps.index.loadTasks();
    const index = loaded ?? { version: 1 as const, notes: {} };

    if (tasks.length === 0) {
      // Most notes have no checkboxes: skip the write when there is nothing to
      // remove, so a backfill over a whole vault does not rewrite this object
      // once per note.
      if (!(path in index.notes)) return;
      delete index.notes[path];
    } else {
      index.notes[path] = tasks;
    }

    await deps.index.saveTasks(index, etag);
  });
}

async function updateTasksForDelete(deps: IndexerDeps, path: string): Promise<void> {
  await deps.index.withRetry(async () => {
    const { index, etag } = await deps.index.loadTasks();
    if (!index || !(path in index.notes)) return; // nothing to remove from an index that doesn't exist or lacks this note
    delete index.notes[path];
    await deps.index.saveTasks(index, etag);
  });
}

// ---------------------------------------------------------------------------
// Publish (never allowed to fail the record)
// ---------------------------------------------------------------------------

async function safePublish(deps: IndexerDeps, tenantId: string, payload: NoteChangedPayload): Promise<void> {
  try {
    await deps.publish(tenantId, payload);
  } catch (err) {
    // publishNoteChanged already swallows its own delivery failures; this is
    // a last-resort guard so a broken publish implementation can never turn
    // an otherwise-successful index/delete into an SQS retry.
    console.error(`indexer: publish failed for ${tenantId}/${payload.path}`, err);
  }
}

async function safeNudge(deps: IndexerDeps, tenantId: string, change: NoteChange): Promise<void> {
  if (!deps.nudge) return;
  try {
    await deps.nudge(tenantId, change);
  } catch (err) {
    // The nudger swallows its own failures; same last-resort guard as safePublish.
    console.error(`indexer: nudge failed: ${err instanceof Error ? err.message : "unknown error"}`);
  }
}

// ---------------------------------------------------------------------------
// Core operations
// ---------------------------------------------------------------------------

/**
 * Index (create or update) a single note. Returns:
 * - "unchanged" when the sidecar's etag already matches the object (no
 *   Bedrock call is made in this case);
 * - "indexed" when the note was (re-)parsed, chunked, embedded as needed,
 *   and the sidecar/graph/lexical index were updated;
 * - "deleted" when the object no longer exists in the vault (the S3 change
 *   notification raced with a delete) — in this case the deletion path runs
 *   instead.
 */
export async function indexNote(
  scope: IndexScope,
  path: string,
  deps: IndexerDeps,
): Promise<"unchanged" | "indexed" | "deleted"> {
  const object = await deps.vault.read(path);
  if (!object) {
    await removeNote(scope, path, deps);
    return "deleted";
  }

  const existingSidecar = await deps.index.getSidecar(path);
  if (existingSidecar && existingSidecar.etag === object.etag && existingSidecar.schemaVersion === CURRENT_SIDECAR_SCHEMA) {
    return "unchanged";
  }

  const note = parseNote(path, object.content);
  const chunks = chunkNote(note);
  const oldChunks = existingSidecar?.chunks ?? [];
  const { toEmbed, toDeleteIds } = diffChunks(chunks, oldChunks);
  const tasks = extractTasks(note.body, note.headings);

  await embedAndPutChunks(deps, path, note, toEmbed);
  await deps.vectors.delete(toDeleteIds);

  // Lexical before tasks before graph: the MCP-side view cache is keyed on
  // the graph ETag, so the graph write is what makes the new lexical and
  // tasks entries visible.
  await updateLexicalForUpsert(deps, path, note);
  await updateTasksForUpsert(deps, path, tasks);
  await updateGraphForUpsert(deps, path, note, object, tasks);

  // The sidecar is written LAST. It records the ETag and schema version that
  // make a retry short-circuit as "unchanged", so it must only exist once
  // vectors, the lexical index, the tasks index and the graph all reflect
  // this version. If any earlier step fails, the SQS retry redoes the whole
  // note (vector ids are deterministic, so re-putting them is idempotent).
  const sidecar: Sidecar = {
    path,
    etag: object.etag,
    title: note.title,
    aliases: note.aliases,
    tags: note.tags,
    frontmatter: note.frontmatter,
    headings: note.headings,
    outlinks: note.links,
    attachments: note.attachments,
    chunks: chunks.map((c) => ({ id: c.id, headingPath: c.headingPath, hash: c.hash })),
    indexedAt: new Date().toISOString(),
    schemaVersion: CURRENT_SIDECAR_SCHEMA,
  };
  await deps.index.putSidecar(sidecar);

  // A schema backfill (same etag, older sidecar schema) changes index fields,
  // not the note: subscribers hear nothing. Only a real content change publishes.
  const contentChanged = !existingSidecar || existingSidecar.etag !== object.etag;
  if (contentChanged) {
    const kind = existingSidecar ? "updated" : "created";
    await safePublish(deps, scope.tenantId, {
      path,
      kind,
      vault: scope.vaultId,
      title: note.title,
      tags: note.tags,
      summary: note.body.slice(0, 300),
    });
    await safeNudge(deps, scope.tenantId, { path, kind, frontmatter: note.frontmatter });
  }

  return "indexed";
}

/** Remove a deleted note's vectors, sidecar, graph entry, and lexical entry. */
export async function removeNote(scope: IndexScope, path: string, deps: IndexerDeps): Promise<void> {
  const existingSidecar = await deps.index.getSidecar(path);

  if (existingSidecar && existingSidecar.chunks.length > 0) {
    await deps.vectors.delete(existingSidecar.chunks.map((c) => c.id));
  }

  await updateLexicalForDelete(deps, path);
  await updateTasksForDelete(deps, path);
  await updateGraphForDelete(deps, path);
  // Sidecar last, so a failure above retries with the chunk manifest intact.
  await deps.index.deleteSidecar(path);

  await safePublish(deps, scope.tenantId, {
    path,
    kind: "deleted",
    vault: scope.vaultId,
    ...(existingSidecar?.title !== undefined ? { title: existingSidecar.title } : {}),
    ...(existingSidecar?.tags !== undefined ? { tags: existingSidecar.tags } : {}),
  });
}

// ---------------------------------------------------------------------------
// SQS / S3 event plumbing
// ---------------------------------------------------------------------------

interface S3ObjectNotificationRecord {
  eventName: string;
  s3: { object: { key: string; eTag?: string } };
}

interface S3ObjectNotificationBody {
  Event?: string;
  Records?: S3ObjectNotificationRecord[];
}

/** Lazy, so a deployment without the nudge never builds its clients. */
const lazyNudger: Nudger = {
  noteChanged: (tenantId, change) => defaultNudger().noteChanged(tenantId, change),
  onTrailing: (tenantId) => defaultNudger().onTrailing(tenantId),
};

const VAULT_KEY_RE = /^tenants\/([^/]+)\/vaults\/([^/]+)\/vault\/(.+\.md)$/;

/** S3 URL-encodes keys, using "+" for spaces. Decode both. */
function decodeS3Key(rawKey: string): string {
  return decodeURIComponent(rawKey.replace(/\+/g, " "));
}

function parseVaultKey(rawKey: string): (IndexScope & { path: string }) | null {
  const key = decodeS3Key(rawKey);
  const match = VAULT_KEY_RE.exec(key);
  if (!match) return null;
  return { tenantId: match[1], vaultId: match[2], path: match[3] };
}

async function processS3Record(
  record: S3ObjectNotificationRecord,
  depsFor: (tenantId: string, vaultId: string) => IndexerDeps,
): Promise<void> {
  const parsed = parseVaultKey(record.s3.object.key);
  if (!parsed) return; // outside tenants/*/vaults/*/vault/ or not a .md file — not indexed (old-layout keys included)

  const { tenantId, vaultId, path } = parsed;
  const scope: IndexScope = { tenantId, vaultId };
  const deps = depsFor(tenantId, vaultId);

  if (record.eventName.startsWith("ObjectRemoved:")) {
    // S3 notifications through a standard SQS queue are unordered, and two
    // consumers run concurrently: a Removed event can be processed after a
    // later re-create (delete then write, move A->B->A). If the key exists
    // now, this event is stale; the Created event for the current object
    // covers it, so skip the removal.
    if (await deps.vault.exists(path)) {
      console.log(`indexer: skipping stale ObjectRemoved for ${tenantId}/${vaultId}/${path} (object exists)`);
      return;
    }
    await removeNote(scope, path, deps);
  } else if (record.eventName.startsWith("ObjectCreated:")) {
    await indexNote(scope, path, deps);
  }
  // Any other event type (e.g. lifecycle transitions) is ignored.
}

async function processSqsRecord(
  record: SQSRecord,
  depsFor: (tenantId: string, vaultId: string) => IndexerDeps,
  nudger: Nudger,
): Promise<void> {
  const body = JSON.parse(record.body) as S3ObjectNotificationBody;
  if (body.Event === "s3:TestEvent") return; // S3 -> SQS subscription confirmation, not a real change

  // The delayed follow-up the nudger queued for the end of a burst
  // (src/indexer/nudge.ts). onTrailing never throws, so this record is never retried.
  const trailingFor = trailingTenant(body);
  if (trailingFor !== null) {
    await nudger.onTrailing(trailingFor);
    return;
  }

  for (const s3Record of body.Records ?? []) {
    await processS3Record(s3Record, depsFor);
  }
}

/**
 * Builds an SQSHandler-shaped function from a per-tenant deps factory, so
 * tests can inject fakes while the real `handler` export below wires up
 * `defaultDeps`. Failures are isolated per SQS record: a thrown error (e.g.
 * Bedrock or S3 propagating) reports that record's messageId in
 * `batchItemFailures` so SQS retries just that record, while other records
 * in the same batch still succeed.
 */
export function createHandler(
  depsFor: (tenantId: string, vaultId: string) => IndexerDeps,
  nudger: Nudger = lazyNudger,
): (event: SQSEvent) => Promise<SQSBatchResponse> {
  return async (event: SQSEvent): Promise<SQSBatchResponse> => {
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];

    for (const record of event.Records) {
      try {
        await processSqsRecord(record, depsFor, nudger);
      } catch (err) {
        console.error(`indexer: failed to process record ${record.messageId}`, err);
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures };
  };
}

export const handler: SQSHandler = createHandler(defaultDeps) as SQSHandler;
