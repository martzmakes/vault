// Per-vault, per-container cache of the graph, backlinks map, and lexical
// index, keyed by a `${tenantId}/${vaultId}` cache key. Re-checks the graph
// ETag (a cheap HeadObject) at most once every 30 seconds and only reloads
// the full graph/lexical payload when it changed.
import { buildBacklinks } from "../core/links.js";
import type { Graph, TasksIndex } from "../core/types.js";
import type { LexicalNoteInput } from "../core/lexical.js";
import type MiniSearch from "minisearch";
import type { IndexStoreLike } from "./deps.js";

export interface VaultView {
  graph: Graph;
  backlinks: Record<string, string[]>;
  lexical: MiniSearch<LexicalNoteInput> | null;
}

interface CacheEntry {
  view: VaultView;
  etag: string | null;
  lastCheckedAt: number;
}

const CHECK_INTERVAL_MS = 30_000;

const cache = new Map<string, CacheEntry>();

interface TasksCacheEntry {
  index: TasksIndex;
  etag: string | null;
  lastCheckedAt: number;
}

const tasksCache = new Map<string, TasksCacheEntry>();

export function emptyTasksIndex(): TasksIndex {
  return { version: 1, notes: {} };
}

async function loadView(index: IndexStoreLike): Promise<{ view: VaultView; etag: string | null }> {
  const { graph, etag } = await index.loadGraph();
  const { index: lexical } = await index.loadLexical();
  const backlinks = buildBacklinks(graph);
  return { view: { graph, backlinks, lexical }, etag };
}

/**
 * Returns the cached vault view (graph + backlinks + lexical index) for a
 * cache key (`${tenantId}/${vaultId}`), loading it on first use and
 * reloading it whenever the graph's ETag changes (checked at most once per
 * {@link CHECK_INTERVAL_MS}).
 */
export async function getVaultView(cacheKey: string, index: IndexStoreLike): Promise<VaultView> {
  const now = Date.now();
  const existing = cache.get(cacheKey);

  if (!existing) {
    const { view, etag } = await loadView(index);
    cache.set(cacheKey, { view, etag, lastCheckedAt: now });
    return view;
  }

  if (now - existing.lastCheckedAt < CHECK_INTERVAL_MS) {
    return existing.view;
  }

  const currentEtag = await index.headGraphEtag();
  existing.lastCheckedAt = now;

  if (currentEtag === existing.etag) {
    return existing.view;
  }

  const { view, etag } = await loadView(index);
  cache.set(cacheKey, { view, etag, lastCheckedAt: now });
  return view;
}

/** Cached per-vault tasks index, separate from the graph view so tools that never touch tasks never load it. */
export async function getTasksView(cacheKey: string, index: IndexStoreLike): Promise<TasksIndex> {
  const now = Date.now();
  const existing = tasksCache.get(cacheKey);

  if (!existing) {
    const loaded = await index.loadTasks();
    const view = loaded.index ?? emptyTasksIndex();
    tasksCache.set(cacheKey, { index: view, etag: loaded.etag, lastCheckedAt: now });
    return view;
  }

  if (now - existing.lastCheckedAt < CHECK_INTERVAL_MS) return existing.index;

  const currentEtag = await index.headTasksEtag();
  existing.lastCheckedAt = now;

  if (currentEtag === existing.etag) return existing.index;

  const loaded = await index.loadTasks();
  const view = loaded.index ?? emptyTasksIndex();
  tasksCache.set(cacheKey, { index: view, etag: loaded.etag, lastCheckedAt: now });
  return view;
}

/** Test-only: clears every tenant's cached vault view (graph and tasks). */
export function resetVaultViewCache(): void {
  cache.clear();
  tasksCache.clear();
}
