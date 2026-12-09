// Pure key-mapping helpers, and the S3 / S3 Vectors copy-and-rekey loops in
// migrate() exercised against aws-sdk-client-mock plus an in-memory
// TenantsStore fake (running
// the migration twice must not duplicate copies, vectors, or VAULT# rows).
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
  PutVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import {
  cleanupBlocker,
  copyDecision,
  isUuidPrefixed,
  migrate,
  newObjectKey,
  newVectorKey,
  type MigrateTenantsStore,
} from "../../scripts/migrate-layout.js";
import type { VaultRecord } from "../../src/core/types.js";
import type { TenantRecord } from "../../src/mcp/deps.js";

describe("key mapping", () => {
  it("maps vault and index keys and rejects others", () => {
    expect(newObjectKey("tenants/t/vault/A/b.md", "t", "v")).toBe("tenants/t/vaults/v/vault/A/b.md");
    expect(newObjectKey("tenants/t/index/graph.json.gz", "t", "v")).toBe("tenants/t/vaults/v/index/graph.json.gz");
    expect(newObjectKey("tenants/t/vaults/v/vault/A.md", "t", "v")).toBeNull();
    expect(newObjectKey("tenants/other/vault/A.md", "t", "v")).toBeNull();
  });

  it("prefixes vector keys once", () => {
    expect(newVectorKey("c_abc", "0a1b2c3d-0000-4000-8000-000000000000")).toBe("0a1b2c3d-0000-4000-8000-000000000000:c_abc");
    expect(newVectorKey("0a1b2c3d-0000-4000-8000-000000000000:c_abc", "0a1b2c3d-0000-4000-8000-000000000000")).toBeNull();
  });

  it("isUuidPrefixed recognizes any uuid: prefix, not just the current vault's", () => {
    expect(isUuidPrefixed("0a1b2c3d-0000-4000-8000-000000000000:c_abc")).toBe(true);
    expect(isUuidPrefixed("c_abc")).toBe(false);
    expect(isUuidPrefixed("not-a-uuid:c_abc")).toBe(false);
  });
});

const TENANT_ID = "t";
const BUCKET = "bucket";
const VECTOR_BUCKET = "vbucket";

function defaultTenantRecord(overrides: Partial<TenantRecord> = {}): TenantRecord {
  return {
    tenantId: TENANT_ID,
    plan: "pro",
    unmetered: true,
    overrides: {},
    email: "matt@example.com",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    defaultVaultId: null,
    ...overrides,
  };
}

/** In-memory stand-in for TenantsStore, implementing only the structural
 * slice migrate() needs. `vaultsFor` lets tests inspect the VAULT# rows it
 * wrote without a real DynamoDB. */
class FakeTenantsStore implements MigrateTenantsStore {
  private tenant: TenantRecord | null;
  private readonly vaults = new Map<string, VaultRecord[]>();

  constructor(tenant: TenantRecord | null) {
    this.tenant = tenant;
  }

  async getTenant(tenantId: string): Promise<TenantRecord | null> {
    return this.tenant && this.tenant.tenantId === tenantId ? this.tenant : null;
  }

  async listVaults(tenantId: string): Promise<VaultRecord[]> {
    return this.vaults.get(tenantId) ?? [];
  }

  async putVault(tenantId: string, record: VaultRecord): Promise<void> {
    const list = this.vaults.get(tenantId) ?? [];
    list.push(record);
    this.vaults.set(tenantId, list);
  }

  async setDefaultVault(tenantId: string, vaultId: string): Promise<void> {
    if (!this.tenant || this.tenant.tenantId !== tenantId) throw new Error("no META row");
    this.tenant = { ...this.tenant, defaultVaultId: vaultId };
  }

  vaultsFor(tenantId: string): VaultRecord[] {
    return this.vaults.get(tenantId) ?? [];
  }
}

function decodeCopySource(copySource: string): string {
  const withoutBucket = copySource.slice(BUCKET.length + 1);
  return withoutBucket.split("/").map(decodeURIComponent).join("/");
}

/** One entry in a key's version history: an object version or a delete marker. */
interface FakeVersion {
  etag: string | null; // null = delete marker
  at: Date;
  body: string;
}

/**
 * A versioned S3 bucket in memory: every key keeps its full history, a
 * monotonic clock stamps LastModified, CopyObject copies the source's current
 * bytes (and, like a single-part S3 copy, its ETag), and DeleteObjects adds a
 * delete marker. ListObjectsV2 sees current objects; ListObjectVersions sees
 * every version and delete marker.
 */
class FakeBucket {
  readonly keys = new Map<string, FakeVersion[]>();
  private clock = Date.parse("2026-10-02T00:00:00.000Z");

  tick(): Date {
    this.clock += 1000;
    return new Date(this.clock);
  }

  put(key: string, body: string): void {
    const history = this.keys.get(key) ?? [];
    history.push({ etag: `"etag-${body}"`, at: this.tick(), body });
    this.keys.set(key, history);
  }

  remove(key: string): void {
    const history = this.keys.get(key);
    if (!history) return;
    history.push({ etag: null, at: this.tick(), body: "" });
  }

  current(key: string): FakeVersion | null {
    const latest = this.keys.get(key)?.at(-1);
    return latest && latest.etag !== null ? latest : null;
  }

  copy(from: string, to: string): void {
    const src = this.current(from);
    if (!src) throw new Error(`NoSuchKey ${from}`);
    const history = this.keys.get(to) ?? [];
    history.push({ etag: src.etag, at: this.tick(), body: src.body });
    this.keys.set(to, history);
  }

  listCurrent(prefix: string) {
    return [...this.keys.keys()]
      .filter((k) => k.startsWith(prefix) && this.current(k))
      .sort()
      .map((k) => ({ Key: k, ETag: this.current(k)!.etag!, LastModified: this.current(k)!.at }));
  }

  listVersions(prefix: string) {
    const Versions: Array<{ Key: string; ETag: string; LastModified: Date; IsLatest: boolean }> = [];
    const DeleteMarkers: Array<{ Key: string; LastModified: Date; IsLatest: boolean }> = [];
    for (const [key, history] of [...this.keys.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (!key.startsWith(prefix)) continue;
      history.forEach((v, i) => {
        const IsLatest = i === history.length - 1;
        if (v.etag === null) DeleteMarkers.push({ Key: key, LastModified: v.at, IsLatest });
        else Versions.push({ Key: key, ETag: v.etag, LastModified: v.at, IsLatest });
      });
    }
    return { Versions, DeleteMarkers, IsTruncated: false };
  }
}

const VAULT_ID = "11111111-1111-4111-8111-111111111111";
const NEW = (rest: string) => `tenants/t/vaults/${VAULT_ID}/${rest}`;

describe("migrate", () => {
  const s3 = mockClient(S3Client);
  const vectors = mockClient(S3VectorsClient);

  // Stateful fakes: a versioned bucket and a map of current vector rows, both
  // mutated by the command handlers below so a second migrate() call in the
  // same test sees the first call's effects.
  let bucket: FakeBucket;
  let vectorRows: Map<string, { data: unknown; metadata: unknown }>;
  let tenants: FakeTenantsStore;
  let deleteErrors: Array<{ Key: string; Code: string }>;

  const FOREIGN_UUID = "0a1b2c3d-0000-4000-8000-000000000000";

  beforeEach(() => {
    s3.reset();
    vectors.reset();
    bucket = new FakeBucket();
    bucket.put("tenants/t/vault/A.md", "a");
    bucket.put("tenants/t/vault/B/C.md", "b");
    bucket.put("tenants/t/index/graph.json.gz", "graph");
    deleteErrors = [];
    vectorRows = new Map([
      ["c_abc", { data: { float32: [1, 2] }, metadata: { path: "A.md" } }],
      [`${FOREIGN_UUID}:c_xyz`, { data: { float32: [3, 4] }, metadata: { path: "B.md", vault: FOREIGN_UUID } }],
    ]);
    tenants = new FakeTenantsStore(defaultTenantRecord());

    s3.on(ListObjectsV2Command).callsFake((input: { Prefix: string }) => ({ Contents: bucket.listCurrent(input.Prefix), IsTruncated: false }));
    s3.on(ListObjectVersionsCommand).callsFake((input: { Prefix: string }) => bucket.listVersions(input.Prefix));
    s3.on(CopyObjectCommand).callsFake((input: { Key: string; CopySource: string }) => {
      bucket.copy(decodeCopySource(input.CopySource), input.Key);
      return {};
    });
    s3.on(DeleteObjectsCommand).callsFake((input: { Delete: { Objects: Array<{ Key: string }> } }) => {
      const failed = new Set(deleteErrors.map((e) => e.Key));
      for (const o of input.Delete.Objects) if (!failed.has(o.Key)) bucket.remove(o.Key);
      return deleteErrors.length > 0 ? { Errors: deleteErrors } : {};
    });

    vectors.on(ListVectorsCommand).callsFake(() => ({
      vectors: [...vectorRows.entries()].map(([key, v]) => ({ key, data: v.data, metadata: v.metadata })),
      nextToken: undefined,
    }));
    vectors.on(PutVectorsCommand).callsFake((input: { vectors: Array<{ key: string; data: unknown; metadata: unknown }> }) => {
      for (const v of input.vectors) vectorRows.set(v.key, { data: v.data, metadata: v.metadata });
      return {};
    });
    vectors.on(DeleteVectorsCommand).callsFake((input: { keys: string[] }) => {
      for (const key of input.keys) vectorRows.delete(key);
      return {};
    });
  });

  function opts(overrides: Partial<Parameters<typeof migrate>[0]> = {}) {
    return {
      tenantId: TENANT_ID,
      name: "Main",
      cleanup: false,
      bucket: BUCKET,
      vectorBucket: VECTOR_BUCKET,
      tenants,
      s3: new S3Client({}),
      vectors: new S3VectorsClient({}),
      log: () => {},
      ...overrides,
    };
  }

  it("copies every object once, re-keys unprefixed vectors, creates one VAULT row, is idempotent", async () => {
    const first = await migrate(opts());
    expect(first.copied).toBe(3);
    expect(first.skipped).toBe(0);
    expect(first.vectorsRekeyed).toBe(1);
    expect(tenants.vaultsFor(TENANT_ID)).toHaveLength(1);
    expect(s3.commandCalls(CopyObjectCommand)[0]!.args[0].input).toMatchObject({ MetadataDirective: "COPY" });
    expect(vectorRows.get(`${first.vaultId}:c_abc`)).toEqual({ data: { float32: [1, 2] }, metadata: { path: "A.md", vault: first.vaultId } });
    expect(vectorRows.has("c_abc")).toBe(false);
    expect(vectorRows.has(`${FOREIGN_UUID}:c_xyz`)).toBe(true);
    expect((await tenants.getTenant(TENANT_ID))?.defaultVaultId).toBe(first.vaultId);

    const second = await migrate(opts());
    expect(second.copied).toBe(0);
    expect(second.skipped).toBe(3);
    expect(second.vectorsRekeyed).toBe(0);
    expect(tenants.vaultsFor(TENANT_ID)).toHaveLength(1);
    expect(second.vaultId).toBe(first.vaultId);
    expect(s3.commandCalls(CopyObjectCommand)).toHaveLength(3);
  });

  it("reuses an explicitly given --vault, creating its row if missing and making it the default when unset", async () => {
    const result = await migrate(opts({ vaultId: VAULT_ID }));
    expect(result.vaultId).toBe(VAULT_ID);
    expect(tenants.vaultsFor(TENANT_ID)).toEqual([expect.objectContaining({ vaultId: VAULT_ID, name: "Main" })]);
    expect((await tenants.getTenant(TENANT_ID))?.defaultVaultId).toBe(VAULT_ID);
  });

  it("rejects a --vault that is not a UUID (re-runs could not tell its vector keys were already re-keyed)", async () => {
    await expect(migrate(opts({ vaultId: "main" }))).rejects.toThrow(/UUID/);
    expect(tenants.vaultsFor(TENANT_ID)).toHaveLength(0);
  });

  it("refuses without a META row", async () => {
    const emptyTenants = new FakeTenantsStore(null);
    await expect(migrate(opts({ tenants: emptyTenants }))).rejects.toThrow(/META/);
  });

  it("with cleanup, deletes old keys only after every destination is verified, and never copies", async () => {
    await migrate(opts({ vaultId: VAULT_ID }));
    const copiesBefore = s3.commandCalls(CopyObjectCommand).length;
    const r = await migrate(opts({ cleanup: true }));
    expect(r.copied).toBe(0);
    expect(r.deleted).toBe(3);
    expect(s3.commandCalls(CopyObjectCommand)).toHaveLength(copiesBefore);
    const del = s3.commandCalls(DeleteObjectsCommand)[0]!.args[0].input.Delete!.Objects!.map((o) => o.Key);
    expect(del).toEqual(
      expect.arrayContaining(["tenants/t/vault/A.md", "tenants/t/vault/B/C.md", "tenants/t/index/graph.json.gz"]),
    );
    expect(s3.commandCalls(DeleteObjectsCommand)[0]!.args[0].input.Delete!.Quiet).toBe(true);
  });

  it("cleanup after the deploy keeps a note edited on the new layout (no re-copy over it)", async () => {
    await migrate(opts({ vaultId: VAULT_ID }));
    bucket.put(NEW("vault/A.md"), "a-edited-after-deploy");
    await migrate(opts({ cleanup: true }));
    expect(bucket.current(NEW("vault/A.md"))?.body).toBe("a-edited-after-deploy");
    expect(bucket.current("tenants/t/vault/A.md")).toBeNull();
  });

  it("a plain re-run after the deploy neither overwrites a newer note nor resurrects a deleted one", async () => {
    await migrate(opts({ vaultId: VAULT_ID }));
    bucket.put(NEW("vault/A.md"), "a-edited-after-deploy");
    bucket.remove(NEW("vault/B/C.md"));
    const again = await migrate(opts({ vaultId: VAULT_ID }));
    expect(again.copied).toBe(0);
    expect(bucket.current(NEW("vault/A.md"))?.body).toBe("a-edited-after-deploy");
    expect(bucket.current(NEW("vault/B/C.md"))).toBeNull();
  });

  it("re-copies a note written on the old layout after the copy, but never overwrites its index objects", async () => {
    await migrate(opts({ vaultId: VAULT_ID }));
    bucket.put("tenants/t/vault/A.md", "a-written-in-window");
    bucket.put("tenants/t/index/graph.json.gz", "graph-written-in-window");
    const again = await migrate(opts({ vaultId: VAULT_ID }));
    expect(again.copied).toBe(1);
    expect(bucket.current(NEW("vault/A.md"))?.body).toBe("a-written-in-window");
    expect(bucket.current(NEW("index/graph.json.gz"))?.body).toBe("graph");
  });

  it("cleanup refuses (and deletes nothing) while an old-layout note is newer than its copy", async () => {
    await migrate(opts({ vaultId: VAULT_ID }));
    bucket.put("tenants/t/vault/A.md", "a-written-in-window");
    await expect(migrate(opts({ cleanup: true }))).rejects.toThrow(/cleanup refused.*tenants\/t\/vault\/A\.md/s);
    expect(s3.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
    expect(bucket.current("tenants/t/vault/A.md")?.body).toBe("a-written-in-window");
  });

  it("cleanup refuses when a destination never existed, and never creates a vault", async () => {
    await expect(migrate(opts({ cleanup: true }))).rejects.toThrow(/no default vault/);
    expect(tenants.vaultsFor(TENANT_ID)).toHaveLength(0);
    await migrate(opts({ vaultId: VAULT_ID }));
    bucket.put("tenants/t/vault/New.md", "new");
    await expect(migrate(opts({ cleanup: true }))).rejects.toThrow(/destination missing/);
  });

  it("cleanup reports per-key DeleteObjects failures instead of counting them as deleted", async () => {
    await migrate(opts({ vaultId: VAULT_ID }));
    deleteErrors = [{ Key: "tenants/t/vault/A.md", Code: "AccessDenied" }];
    await expect(migrate(opts({ cleanup: true }))).rejects.toThrow(/1 delete\(s\) failed.*AccessDenied/);
  });

  it("drops an unprefixed vector whose prefixed twin exists instead of overwriting the twin", async () => {
    vectorRows.set(`${VAULT_ID}:c_abc`, { data: { float32: [9, 9] }, metadata: { path: "A.md", vault: VAULT_ID } });
    const r = await migrate(opts({ vaultId: VAULT_ID }));
    expect(r.vectorsRekeyed).toBe(0);
    expect(vectorRows.has("c_abc")).toBe(false);
    expect(vectorRows.get(`${VAULT_ID}:c_abc`)?.data).toEqual({ float32: [9, 9] });
  });
});

describe("copyDecision / cleanupBlocker", () => {
  const at = (s: number) => new Date(Date.UTC(2026, 9, 2, 0, 0, s));
  const src = { key: "k", etag: '"e1"', lastModified: at(10) };

  it("copies when the destination never existed or the source is the newer write", () => {
    expect(copyDecision(src, undefined, "vault")).toBe("copy");
    expect(copyDecision(src, { current: { etag: '"e0"', lastModified: at(5) }, latestAt: at(5) }, "vault")).toBe("copy");
  });

  it("skips same bytes, newer destinations, deleted destinations and existing index objects", () => {
    expect(copyDecision(src, { current: { etag: '"e1"', lastModified: at(20) }, latestAt: at(20) }, "vault")).toBe("same");
    expect(copyDecision(src, { current: { etag: '"e2"', lastModified: at(20) }, latestAt: at(20) }, "vault")).toBe("dest-newer");
    expect(copyDecision(src, { current: null, latestAt: at(20) }, "vault")).toBe("dest-deleted");
    expect(copyDecision(src, { current: { etag: '"e0"', lastModified: at(5) }, latestAt: at(5) }, "index")).toBe("index-exists");
  });

  it("a multipart source (copy ETag differs) is not re-copied once copied", () => {
    const multipart = { key: "k", etag: '"abc-2"', lastModified: at(10) };
    const copied = { current: { etag: '"abc"', lastModified: at(11) }, latestAt: at(11) };
    expect(copyDecision(multipart, copied, "vault")).toBe("dest-newer");
    expect(cleanupBlocker(multipart, copied, "vault")).toBeNull();
  });

  it("cleanup blocks a missing destination and a note written after its copy", () => {
    expect(cleanupBlocker(src, undefined, "index")).toMatch(/missing/);
    expect(cleanupBlocker(src, { current: { etag: '"e0"', lastModified: at(5) }, latestAt: at(5) }, "vault")).toMatch(/written after/);
    expect(cleanupBlocker(src, { current: null, latestAt: at(20) }, "vault")).toBeNull();
  });
});
