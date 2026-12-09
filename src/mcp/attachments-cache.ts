// Per-container caches for attachments: the recursive attachment listing
// behind list_attachments/get_attachment_url/read_attachment's bare-name
// resolution (30 s, per `${tenantId}/${vaultId}`), and the tenant's total
// attachment storage used across every vault, behind get_usage and the
// storage cap in write_attachment/begin_attachment_upload (5 min, per
// tenantId). Both are invalidated by this container's own writes/deletes;
// see docs/specs/2026-10-04-m4-attachments-design.md section 2.
import type { AttachmentEntry } from "../core/types.js";
import type { VaultStoreLike } from "./deps.js";

const LIST_CACHE_MS = 30_000;
const STORAGE_CACHE_MS = 5 * 60_000;

interface ListEntry {
  attachments: AttachmentEntry[];
  at: number;
}

interface StorageEntry {
  usedBytes: number;
  at: number;
}

const listCache = new Map<string, ListEntry>();
const storageCache = new Map<string, StorageEntry>();

/**
 * The vault's non-`.md` objects (every folder, not just one), sorted by
 * path, cached for {@link LIST_CACHE_MS} per `${tenantId}/${vaultId}` cache
 * key. Backs list_attachments' paging and get_attachment_url/
 * read_attachment's bare-filename resolution.
 */
export async function getAttachmentsList(cacheKey: string, vault: VaultStoreLike): Promise<AttachmentEntry[]> {
  const now = Date.now();
  const cached = listCache.get(cacheKey);
  if (cached && now - cached.at < LIST_CACHE_MS) return cached.attachments;

  const objects = await vault.listObjects();
  const attachments = objects
    .filter((o) => !o.path.toLowerCase().endsWith(".md"))
    .map((o) => ({ path: o.path, size: o.size, modified: o.lastModified }))
    .sort((a, b) => a.path.localeCompare(b.path));
  listCache.set(cacheKey, { attachments, at: now });
  return attachments;
}

/**
 * Total attachment bytes across every vault the tenant has, cached for
 * {@link STORAGE_CACHE_MS} per tenantId; `loader` computes it fresh on a
 * cache miss (summing `listObjects()` across every vault is Deps-shaped
 * work the caller owns, not this module).
 */
export async function getStorageUsed(tenantId: string, loader: () => Promise<number>): Promise<number> {
  const now = Date.now();
  const cached = storageCache.get(tenantId);
  if (cached && now - cached.at < STORAGE_CACHE_MS) return cached.usedBytes;

  const usedBytes = await loader();
  storageCache.set(tenantId, { usedBytes, at: now });
  return usedBytes;
}

/**
 * Drops the tenant's storage-used figure, and the attachments listing for
 * one vault (or every vault of the tenant's this container has cached, when
 * `vaultId` is omitted). Called after every attachment write, upload-begin
 * and delete.
 */
export function invalidateAttachments(tenantId: string, vaultId?: string): void {
  storageCache.delete(tenantId);
  if (vaultId !== undefined) {
    listCache.delete(`${tenantId}/${vaultId}`);
    return;
  }
  for (const key of listCache.keys()) {
    if (key.startsWith(`${tenantId}/`)) listCache.delete(key);
  }
}

/** Test-only: drop every cached attachments listing and storage-used figure. */
export function resetAttachmentCaches(): void {
  listCache.clear();
  storageCache.clear();
}
