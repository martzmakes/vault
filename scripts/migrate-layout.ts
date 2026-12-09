#!/usr/bin/env node
// One-shot migration from the original single-vault layout to the per-vault
// layout: see docs/specs/2026-10-02-m3a-vault-layout-design.md §6.
//
//   tenants/<t>/vault/<path>  -> tenants/<t>/vaults/<v>/vault/<path>
//   tenants/<t>/index/<obj>   -> tenants/<t>/vaults/<v>/index/<obj>
//   vector key <id>           -> vector key <v>:<id>  (metadata gains "vault")
//
// Usage:
//   npm run migrate-layout -- --tenant <id> [--name Main] [--vault <uuid>] [--cleanup]
//
// Requires an existing META row for --tenant (run `npm run tenants -- set`
// first). Safe to re-run, before AND after the deploy that switches the code
// to the new layout:
//   - a note is copied only when its destination never existed, or when the
//     old-layout source was written after the destination's latest version
//     (a write that landed on the old layout between the copy and the
//     deploy); a destination edited or deleted on the new layout is never
//     overwritten or resurrected;
//   - an index object (sidecar, graph, lexical, tasks) is copied only when
//     its destination never existed: a re-copied note's stale sidecar makes
//     the new indexer (or `npm run reindex`) re-index it properly instead;
//   - a vector key that already carries a "<uuid>:" prefix is left alone,
//     and an unprefixed key whose prefixed twin already exists is dropped
//     rather than written over it.
// --cleanup does NOT copy or re-key anything: it only verifies, then deletes
// the old `vault/` and `index/` prefixes. It refuses when any old note has
// no destination or was written after its destination's latest version.
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  DeleteVectorsCommand,
  ListVectorsCommand,
  type ListVectorsOutput,
  PutVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import type { DocumentType } from "@smithy/types";
import { vaultKey } from "../src/core/paths.js";
import type { VaultRecord } from "../src/core/types.js";
import type { TenantRecord } from "../src/mcp/deps.js";
import { TenantsStore } from "../src/aws/tenants-store.js";
import { stackOutputs } from "./stack-outputs.js";

/** Minimal structural slice of TenantsStore that `migrate()` needs, so tests
 * can pass an in-memory fake instead of a real DynamoDB-backed store. */
export interface MigrateTenantsStore {
  getTenant(tenantId: string): Promise<TenantRecord | null>;
  listVaults(tenantId: string): Promise<VaultRecord[]>;
  putVault(tenantId: string, record: VaultRecord): Promise<void>;
  setDefaultVault(tenantId: string, vaultId: string): Promise<void>;
}

const UUID_PREFIX_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True if `key` already carries a `<uuid>:` vault prefix. */
export function isUuidPrefixed(key: string): boolean {
  return UUID_PREFIX_RE.test(key);
}

/** Maps an old-layout object key to its new-layout key, or `null` if `oldKey`
 * is not an old-layout key for this tenant (already migrated, or another
 * tenant's key). */
export function newObjectKey(oldKey: string, tenantId: string, vaultId: string): string | null {
  const escaped = tenantId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const vaultMatch = oldKey.match(new RegExp(`^tenants/${escaped}/vault/(.+)$`));
  if (vaultMatch) return vaultKey(tenantId, vaultId, "vault", vaultMatch[1]!);
  const indexMatch = oldKey.match(new RegExp(`^tenants/${escaped}/index/(.+)$`));
  if (indexMatch) return vaultKey(tenantId, vaultId, "index", indexMatch[1]!);
  return null;
}

/** Maps an old (unprefixed) vector key to its new `<vaultId>:<key>` form, or
 * `null` if `key` already carries any `<uuid>:` prefix. */
export function newVectorKey(key: string, vaultId: string): string | null {
  if (isUuidPrefixed(key)) return null;
  return `${vaultId}:${key}`;
}

/** Same per-segment percent-encoding as src/aws/vault-store.ts's private
 * `copySource` helper: keeps "/" as a path separator but encodes everything
 * else, as S3's CopyObject CopySource requires. */
function copySource(bucket: string, key: string): string {
  return `${bucket}/${key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

/** Runs `fn` over `items` with at most `limit` concurrent in flight. */
async function mapPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const item = items[next++]!;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

/** One current object under an old-layout prefix. */
export interface SourceObject {
  key: string;
  etag?: string;
  lastModified?: Date;
}

/** What the versioned bucket knows about one new-layout key: its current
 * object (null when the latest entry is a delete marker) and the time of its
 * latest entry, version or delete marker. A key absent from the map never
 * existed. */
export interface DestState {
  current: { etag?: string; lastModified?: Date } | null;
  latestAt: Date | null;
}

async function listAllKeys(s3: S3Client, bucket: string, prefix: string): Promise<SourceObject[]> {
  const out: SourceObject[] = [];
  let token: string | undefined;
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, ContinuationToken: token }));
    for (const obj of res.Contents ?? []) if (obj.Key) out.push({ key: obj.Key, etag: obj.ETag, lastModified: obj.LastModified });
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return out;
}

/** Every key (live or deleted) under `prefix`, from ListObjectVersions. */
async function listDestStates(s3: S3Client, bucket: string, prefix: string): Promise<Map<string, DestState>> {
  const states = new Map<string, DestState>();
  const stateFor = (key: string): DestState => {
    let st = states.get(key);
    if (!st) {
      st = { current: null, latestAt: null };
      states.set(key, st);
    }
    return st;
  };
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const res = await s3.send(
      new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker }),
    );
    for (const v of res.Versions ?? []) {
      if (!v.Key) continue;
      const st = stateFor(v.Key);
      if (v.IsLatest) {
        st.current = { etag: v.ETag, lastModified: v.LastModified };
        st.latestAt = v.LastModified ?? null;
      }
    }
    for (const m of res.DeleteMarkers ?? []) {
      if (!m.Key) continue;
      const st = stateFor(m.Key);
      if (m.IsLatest) {
        st.current = null;
        st.latestAt = m.LastModified ?? null;
      }
    }
    keyMarker = res.IsTruncated ? res.NextKeyMarker : undefined;
    versionIdMarker = res.IsTruncated ? res.NextVersionIdMarker : undefined;
  } while (keyMarker);
  return states;
}

export type CopyDecision = "copy" | "same" | "dest-newer" | "dest-deleted" | "index-exists";

/** Whether to copy one old-layout object onto its new-layout key. Never
 * overwrites a destination that was edited or deleted after the copy (the
 * new layout is live once deployed), never overwrites an index object, and
 * re-copies a note only when the old-layout source is the newer write. */
export function copyDecision(src: SourceObject, dest: DestState | undefined, kind: "vault" | "index"): CopyDecision {
  if (!dest) return "copy";
  if (!dest.current) return "dest-deleted";
  if (src.etag !== undefined && dest.current.etag === src.etag) return "same";
  if (kind === "index") return "index-exists";
  if (src.lastModified && dest.latestAt && src.lastModified.getTime() >= dest.latestAt.getTime()) return "copy";
  return "dest-newer";
}

/** Null when an old-layout object is safe to delete, else why not. A note is
 * safe once its destination holds the same bytes or has a later entry
 * (the copy itself, or a later edit/delete on the new layout); an index
 * object once its destination ever existed (index data is derived: a note
 * re-copied after it is re-indexed from its own content). */
export function cleanupBlocker(src: SourceObject, dest: DestState | undefined, kind: "vault" | "index"): string | null {
  if (!dest) return "destination missing";
  if (kind === "index") return null;
  if (dest.current && src.etag !== undefined && dest.current.etag === src.etag) return null;
  if (src.lastModified && dest.latestAt && dest.latestAt.getTime() > src.lastModified.getTime()) return null;
  return "old-layout note was written after its copy (re-run migrate-layout without --cleanup first)";
}

export interface MigrateOpts {
  tenantId: string;
  vaultId?: string;
  name: string;
  cleanup: boolean;
  bucket: string;
  vectorBucket: string;
  tenants: MigrateTenantsStore;
  s3: S3Client;
  vectors: S3VectorsClient;
  log?: (line: string) => void;
}

export interface MigrateResult {
  vaultId: string;
  copied: number;
  skipped: number;
  vectorsRekeyed: number;
  deleted: number;
}

function oldVaultPrefix(tenantId: string): string {
  return `tenants/${tenantId}/vault/`;
}
function oldIndexPrefix(tenantId: string): string {
  return `tenants/${tenantId}/index/`;
}
function newVaultRootPrefix(tenantId: string, vaultId: string): string {
  // vaultKey(t, v, "vault", "") is "tenants/<t>/vaults/<v>/vault/"; its parent
  // covers both the vault/ and index/ halves in one versions listing.
  return vaultKey(tenantId, vaultId, "vault", "").replace(/vault\/$/, "");
}

/** Vault-row reuse: an explicit --vault wins (creating the row if missing);
 * else the tenant's existing defaultVaultId; else its one existing vault;
 * else a freshly created vault named `opts.name`. Whichever it is becomes
 * the default when the tenant has no (valid) default yet. */
async function resolveVaultRow(opts: MigrateOpts, tenant: TenantRecord): Promise<string> {
  const vaults = await opts.tenants.listVaults(opts.tenantId);
  const now = new Date().toISOString();
  const hasValidDefault = tenant.defaultVaultId !== null && vaults.some((v) => v.vaultId === tenant.defaultVaultId);

  let vaultId: string;
  if (opts.vaultId) {
    vaultId = opts.vaultId;
    if (!vaults.some((v) => v.vaultId === vaultId)) {
      await opts.tenants.putVault(opts.tenantId, { vaultId, name: opts.name, createdAt: now, updatedAt: now });
    }
  } else if (hasValidDefault) {
    return tenant.defaultVaultId!;
  } else if (vaults.length === 1) {
    vaultId = vaults[0]!.vaultId;
  } else {
    vaultId = randomUUID();
    await opts.tenants.putVault(opts.tenantId, { vaultId, name: opts.name, createdAt: now, updatedAt: now });
  }

  if (!hasValidDefault) await opts.tenants.setDefaultVault(opts.tenantId, vaultId);
  return vaultId;
}

/** --cleanup never creates a vault: it verifies against one that the copy
 * already populated (the explicit --vault, else the default, else the only one). */
async function existingVault(opts: MigrateOpts, tenant: TenantRecord): Promise<string> {
  const vaults = await opts.tenants.listVaults(opts.tenantId);
  if (opts.vaultId) {
    if (!vaults.some((v) => v.vaultId === opts.vaultId)) throw new Error(`cleanup refused: vault ${opts.vaultId} has no VAULT# row; run the copy first`);
    return opts.vaultId;
  }
  if (tenant.defaultVaultId && vaults.some((v) => v.vaultId === tenant.defaultVaultId)) return tenant.defaultVaultId;
  if (vaults.length === 1) return vaults[0]!.vaultId;
  throw new Error("cleanup refused: tenant has no default vault; run the copy first or pass --vault");
}

interface PlannedObject {
  src: SourceObject;
  newKey: string;
  kind: "vault" | "index";
}

async function planObjects(opts: MigrateOpts, vaultId: string): Promise<{ planned: PlannedObject[]; dest: Map<string, DestState> }> {
  const planned: PlannedObject[] = [];
  for (const [kind, prefix] of [
    ["vault", oldVaultPrefix(opts.tenantId)],
    ["index", oldIndexPrefix(opts.tenantId)],
  ] as const) {
    for (const src of await listAllKeys(opts.s3, opts.bucket, prefix)) {
      const newKey = newObjectKey(src.key, opts.tenantId, vaultId);
      if (newKey) planned.push({ src, newKey, kind });
    }
  }
  const dest = await listDestStates(opts.s3, opts.bucket, newVaultRootPrefix(opts.tenantId, vaultId));
  return { planned, dest };
}

async function copyObjects(
  opts: MigrateOpts,
  vaultId: string,
  log: (line: string) => void,
): Promise<{ copied: number; skipped: number; recopied: number }> {
  const { planned, dest } = await planObjects(opts, vaultId);
  const toCopy: PlannedObject[] = [];
  const reasons = new Map<CopyDecision, number>();
  for (const p of planned) {
    const decision = copyDecision(p.src, dest.get(p.newKey), p.kind);
    reasons.set(decision, (reasons.get(decision) ?? 0) + 1);
    if (decision === "copy") toCopy.push(p);
  }
  const recopied = toCopy.filter((p) => dest.has(p.newKey)).length;

  let processed = 0;
  await mapPool(toCopy, 16, async (p) => {
    await opts.s3.send(
      new CopyObjectCommand({
        Bucket: opts.bucket,
        Key: p.newKey,
        CopySource: copySource(opts.bucket, p.src.key),
        MetadataDirective: "COPY",
      }),
    );
    processed++;
    if (processed % 200 === 0) log(`copy: copied ${processed}/${toCopy.length} object(s)`);
  });

  const skipped = planned.length - toCopy.length;
  log(`copy: ${toCopy.length} copied, ${skipped} skipped (${[...reasons].map(([r, n]) => `${r} ${n}`).join(", ")})`);
  if (recopied > 0) {
    log(
      `copy: ${recopied} note(s) were written on the old layout after an earlier copy and were copied again; ` +
        "once the new code is deployed, run `npm run reindex` so their index entries catch up",
    );
  }
  return { copied: toCopy.length, skipped, recopied };
}

type ListedVector = NonNullable<ListVectorsOutput["vectors"]>[number];

/** Lists every vector in the index up front. Mutating the index (put/delete)
 * while paginating through it could shift page boundaries and skip vectors,
 * so the rekey pass never lists and writes at the same time. */
async function listAllVectors(opts: MigrateOpts, indexName: string, returnData: boolean): Promise<ListedVector[]> {
  const out: ListedVector[] = [];
  let nextToken: string | undefined;
  do {
    const res = await opts.vectors.send(
      new ListVectorsCommand({
        vectorBucketName: opts.vectorBucket,
        indexName,
        returnData,
        returnMetadata: returnData,
        maxResults: 500,
        nextToken,
      }),
    );
    for (const v of res.vectors ?? []) out.push(v);
    nextToken = res.nextToken;
  } while (nextToken);
  return out;
}

async function rekeyVectors(opts: MigrateOpts, vaultId: string, log: (line: string) => void): Promise<number> {
  const indexName = `t-${opts.tenantId}`;
  const all = await listAllVectors(opts, indexName, true);
  const existing = new Set(all.map((v) => v.key).filter((k): k is string => k !== undefined));
  const unprefixed = all.filter((v) => v.key !== undefined && newVectorKey(v.key, vaultId) !== null);
  // An unprefixed key whose prefixed twin already exists is either a re-run
  // after an interrupted batch (same data) or an old-layout write that landed
  // after the first re-key: never overwrite the prefixed vector (the new
  // layout may have re-embedded it since); just drop the unprefixed one. A
  // note changed that way is re-indexed from its own content (see copyDecision).
  const toRekey = unprefixed.filter((v) => !existing.has(newVectorKey(v.key!, vaultId)!));
  const dropOnly = unprefixed.filter((v) => existing.has(newVectorKey(v.key!, vaultId)!));
  log(`vectors: ${all.length} listed, ${toRekey.length} to rekey, ${dropOnly.length} already re-keyed (old key dropped)`);

  let rekeyed = 0;
  for (const batch of chunk(toRekey, 100)) {
    await opts.vectors.send(
      new PutVectorsCommand({
        vectorBucketName: opts.vectorBucket,
        indexName,
        vectors: batch.map((v) => ({
          key: newVectorKey(v.key!, vaultId)!,
          data: v.data,
          metadata: { ...((v.metadata as Record<string, unknown>) ?? {}), vault: vaultId } as unknown as DocumentType,
        })),
      }),
    );
    await opts.vectors.send(
      new DeleteVectorsCommand({
        vectorBucketName: opts.vectorBucket,
        indexName,
        keys: batch.map((v) => v.key!),
      }),
    );
    rekeyed += batch.length;
    if (rekeyed % 500 < batch.length) log(`vectors: rekeyed ${rekeyed}/${toRekey.length}`);
  }
  for (const batch of chunk(dropOnly, 100)) {
    await opts.vectors.send(
      new DeleteVectorsCommand({ vectorBucketName: opts.vectorBucket, indexName, keys: batch.map((v) => v.key!) }),
    );
  }

  if (unprefixed.length > 0) {
    const remaining = (await listAllVectors(opts, indexName, false)).filter((v) => v.key !== undefined && !isUuidPrefixed(v.key)).length;
    if (remaining > 0) throw new Error(`vectors: ${remaining} unprefixed key(s) remain after rekey; re-run the migration`);
  }

  return rekeyed;
}

async function cleanupOldKeys(opts: MigrateOpts, vaultId: string, log: (line: string) => void): Promise<number> {
  const { planned, dest } = await planObjects(opts, vaultId);
  const blocked: string[] = [];
  for (const p of planned) {
    const why = cleanupBlocker(p.src, dest.get(p.newKey), p.kind);
    if (why) blocked.push(`${p.src.key} -> ${p.newKey}: ${why}`);
  }
  if (blocked.length > 0) {
    throw new Error(`cleanup refused: ${blocked.length} old object(s) not safely copied:\n${blocked.slice(0, 50).join("\n")}`);
  }

  let deleted = 0;
  for (const batch of chunk(planned.map((p) => p.src.key), 1000)) {
    const res = await opts.s3.send(
      new DeleteObjectsCommand({
        Bucket: opts.bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
      }),
    );
    const errors = res.Errors ?? [];
    if (errors.length > 0) {
      throw new Error(
        `cleanup: ${errors.length} delete(s) failed after ${deleted} succeeded: ` +
          errors.slice(0, 10).map((e) => `${e.Key} ${e.Code}`).join(", "),
      );
    }
    deleted += batch.length;
    if (deleted % 200 < batch.length) log(`cleanup: deleted ${deleted} old object(s)`);
  }

  return deleted;
}

export async function migrate(opts: MigrateOpts): Promise<MigrateResult> {
  const log = opts.log ?? console.log;
  if (opts.vaultId !== undefined && !UUID_RE.test(opts.vaultId)) {
    // Vector re-keying recognises an already-migrated key by its "<uuid>:"
    // prefix; a non-UUID vault id would be re-prefixed on every re-run.
    throw new Error(`--vault must be a UUID (got ${opts.vaultId})`);
  }

  const tenant = await opts.tenants.getTenant(opts.tenantId);
  if (!tenant) throw new Error(`tenant ${opts.tenantId} has no META row; run \`npm run tenants -- set\` first`);

  if (opts.cleanup) {
    // Cleanup runs after the deploy, when the new layout is live: it must
    // never copy or re-key (that would overwrite newer new-layout writes).
    const vaultId = await existingVault(opts, tenant);
    const deleted = await cleanupOldKeys(opts, vaultId, log);
    log(`migrate: cleanup deleted ${deleted} old object(s)`);
    return { vaultId, copied: 0, skipped: 0, vectorsRekeyed: 0, deleted };
  }

  const vaultId = await resolveVaultRow(opts, tenant);

  const { copied, skipped } = await copyObjects(opts, vaultId, log);
  const vectorsRekeyed = await rekeyVectors(opts, vaultId, log);

  log(`migrate: tenant ${opts.tenantId} -> vault ${vaultId}: copied ${copied}, skipped ${skipped}, vectorsRekeyed ${vectorsRekeyed}`);

  return { vaultId, copied, skipped, vectorsRekeyed, deleted: 0 };
}

// ---- CLI ----

interface CliArgs {
  tenant: string;
  name: string;
  vault: string | null;
  cleanup: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let tenant: string | null = null;
  let name = "Main";
  let vault: string | null = null;
  let cleanup = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tenant") tenant = argv[++i];
    else if (a === "--name") name = argv[++i]!;
    else if (a === "--vault") vault = argv[++i];
    else if (a === "--cleanup") cleanup = true;
  }
  if (!tenant) throw new Error("usage: migrate-layout --tenant <id> [--name Main] [--vault <uuid>] [--cleanup]");
  return { tenant, name, vault, cleanup };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const out = await stackOutputs();
  const bucket = out.VaultBucketName;
  const vectorBucket = out.VectorBucketName;
  const tableName = out.TenantsTableName;
  if (!bucket || !vectorBucket || !tableName) {
    throw new Error("stack outputs missing VaultBucketName/VectorBucketName/TenantsTableName");
  }

  const result = await migrate({
    tenantId: args.tenant,
    vaultId: args.vault ?? undefined,
    name: args.name,
    cleanup: args.cleanup,
    bucket,
    vectorBucket,
    tenants: new TenantsStore(tableName),
    s3: new S3Client({}),
    vectors: new S3VectorsClient({}),
  });

  console.log(JSON.stringify(result, null, 2));
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
