import { beforeEach, describe, expect, it } from "vitest";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { TenantsStore, tenantPk, usageSk, rateSk } from "../../src/aws/tenants-store.js";

const ddb = mockClient(DynamoDBDocumentClient);

describe("TenantsStore", () => {
  let store: TenantsStore;

  beforeEach(() => {
    ddb.reset();
    store = new TenantsStore(
      "TenantsTableTest",
      DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })),
    );
  });

  it("constructs with the default client (fast timeouts, maxAttempts 2) without throwing", () => {
    expect(() => new TenantsStore("TenantsTableTest")).not.toThrow();
  });

  it("builds the key layout", () => {
    expect(tenantPk("t1")).toBe("TENANT#t1");
    expect(usageSk("2026-10")).toBe("USAGE#2026-10");
    expect(rateSk("client-a", "ops#29912345")).toBe("RATE#client-a#ops#29912345");
  });

  it("getTenant returns null when there is no META row", async () => {
    ddb.on(GetCommand).resolves({});
    expect(await store.getTenant("t1")).toBeNull();
    const call = ddb.commandCalls(GetCommand)[0].args[0].input;
    expect(call).toMatchObject({ TableName: "TenantsTableTest", Key: { pk: "TENANT#t1", sk: "META" } });
  });

  it("getTenant maps the META row, defaulting missing fields", async () => {
    ddb.on(GetCommand).resolves({
      Item: { pk: "TENANT#t1", sk: "META", tenantId: "t1", plan: "personal", email: "a@b.c", createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z" },
    });
    expect(await store.getTenant("t1")).toEqual({
      tenantId: "t1",
      plan: "personal",
      unmetered: false,
      overrides: {},
      email: "a@b.c",
      createdAt: "2026-10-02T00:00:00.000Z",
      updatedAt: "2026-10-02T00:00:00.000Z",
      defaultVaultId: null,
    });
  });

  it("getTenant falls back to free when the stored plan is not a known plan id", async () => {
    ddb.on(GetCommand).resolves({ Item: { pk: "TENANT#t1", sk: "META", tenantId: "t1", plan: "platinum" } });
    expect((await store.getTenant("t1"))?.plan).toBe("free");
  });

  it("getUsage returns zeros (including egressBytes) for a month with no row", async () => {
    ddb.on(GetCommand).resolves({});
    expect(await store.getUsage("t1", "2026-10")).toEqual({ agentOperations: 0, semanticSearches: 0, egressBytes: 0 });
  });

  it("incrementUsage issues an atomic ADD and returns the new counters", async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { agentOperations: 7, semanticSearches: 1 } });
    const after = await store.incrementUsage("t1", "2026-10", "agentOperations");
    expect(after).toEqual({ agentOperations: 7, semanticSearches: 1, egressBytes: 0 });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input).toMatchObject({
      TableName: "TenantsTableTest",
      Key: { pk: "TENANT#t1", sk: "USAGE#2026-10" },
      UpdateExpression: "ADD #f :by",
      ExpressionAttributeNames: { "#f": "agentOperations" },
      ExpressionAttributeValues: { ":by": 1 },
      ReturnValues: "ALL_NEW",
    });
  });

  it("incrementUsage ADDs egressBytes by the given amount", async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { agentOperations: 0, semanticSearches: 0, egressBytes: 1234 } });
    const after = await store.incrementUsage("t1", "2026-10", "egressBytes", 1234);
    expect(after).toEqual({ agentOperations: 0, semanticSearches: 0, egressBytes: 1234 });
    const input = ddb.commandCalls(UpdateCommand).at(-1)!.args[0].input;
    expect(input).toMatchObject({
      TableName: "TenantsTableTest",
      Key: { pk: "TENANT#t1", sk: "USAGE#2026-10" },
      UpdateExpression: "ADD #f :by",
      ExpressionAttributeNames: { "#f": "egressBytes" },
      ExpressionAttributeValues: { ":by": 1234 },
      ReturnValues: "ALL_NEW",
    });
  });

  it("incrementRate ADDs the window counter, sets a TTL only once, and returns the count", async () => {
    ddb.on(UpdateCommand).resolves({ Attributes: { count: 3 } });
    const count = await store.incrementRate("t1", "client-a", "ops#29912345", 120);
    expect(count).toBe(3);
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input).toMatchObject({
      Key: { pk: "TENANT#t1", sk: "RATE#client-a#ops#29912345" },
      UpdateExpression: "ADD #c :one SET #ttl = if_not_exists(#ttl, :ttl)",
      ExpressionAttributeNames: { "#c": "count", "#ttl": "ttl" },
      ReturnValues: "ALL_NEW",
    });
    const ttl = (input.ExpressionAttributeValues as Record<string, number>)[":ttl"];
    expect(ttl).toBeGreaterThan(Math.floor(Date.now() / 1000) + 100);
  });

  it("putTenant writes the META row", async () => {
    ddb.on(PutCommand).resolves({});
    await store.putTenant({
      tenantId: "t1", plan: "pro", unmetered: true, overrides: { monthlyAgentOperations: 1000 }, email: "a@b.c",
      createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z", defaultVaultId: "v1",
    });
    const input = ddb.commandCalls(PutCommand)[0].args[0].input;
    expect(input).toMatchObject({
      TableName: "TenantsTableTest",
      Item: { pk: "TENANT#t1", sk: "META", tenantId: "t1", plan: "pro", unmetered: true, overrides: { monthlyAgentOperations: 1000 }, email: "a@b.c", defaultVaultId: "v1" },
    });
  });

  it("lists vault rows sorted by name and reads defaultVaultId from META", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        { pk: "TENANT#t", sk: "VAULT#b", vaultId: "b", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
        { pk: "TENANT#t", sk: "VAULT#a", vaultId: "a", name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" },
      ],
    });
    const vaults = await store.listVaults("t");
    expect(vaults.map((v) => v.name)).toEqual(["Main", "Work"]);
    const q = ddb.commandCalls(QueryCommand)[0]!.args[0].input;
    expect(q.KeyConditionExpression).toContain("begins_with");

    ddb.on(GetCommand).resolves({ Item: { pk: "TENANT#t", sk: "META", plan: "pro", defaultVaultId: "a" } });
    expect((await store.getTenant("t"))!.defaultVaultId).toBe("a");

    ddb.on(GetCommand).resolves({ Item: { pk: "TENANT#t", sk: "META", plan: "pro" } });
    expect((await store.getTenant("t"))!.defaultVaultId).toBeNull();
  });

  it("putVault writes a VAULT# row and setDefaultVault updates META conditionally", async () => {
    ddb.on(PutCommand).resolves({});
    await store.putVault("t", { vaultId: "a", name: "Main", createdAt: "x", updatedAt: "x" });
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({ pk: "TENANT#t", sk: "VAULT#a", name: "Main" });

    ddb.on(UpdateCommand).resolves({});
    await store.setDefaultVault("t", "a");
    const u = ddb.commandCalls(UpdateCommand)[0]!.args[0].input;
    expect(u.Key).toEqual({ pk: "TENANT#t", sk: "META" });
    expect(u.ConditionExpression).toBe("attribute_exists(pk)");
    expect(u.ExpressionAttributeValues).toMatchObject({ ":v": "a" });
  });

  it("writes, reads, updates and lists job rows newest first", async () => {
    const job = {
      jobId: "20261003T140000Z-0000aaaa",
      type: "import",
      vaultId: "v",
      status: "uploading",
      createdAt: "x",
      updatedAt: "x",
      key: "k",
      counts: { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 },
    } as const;

    ddb.on(PutCommand).resolves({});
    await store.putJob("t", job);
    expect(ddb.commandCalls(PutCommand)[0]!.args[0].input.Item).toMatchObject({
      pk: "TENANT#t",
      sk: "JOB#20261003T140000Z-0000aaaa",
      ttl: expect.any(Number),
    });

    ddb.on(GetCommand).resolves({ Item: { pk: "TENANT#t", sk: "JOB#20261003T140000Z-0000aaaa", ...job } });
    const got = await store.getJob("t", job.jobId);
    expect(got).toMatchObject({ jobId: job.jobId, status: "uploading" });

    ddb.on(GetCommand).resolves({});
    expect(await store.getJob("t", "missing")).toBeNull();

    ddb.on(UpdateCommand).resolves({});
    await store.updateJob("t", job.jobId, { status: "done", counts: { ...job.counts, notes: 2 } });
    const u = ddb.commandCalls(UpdateCommand).at(-1)!.args[0].input;
    expect(u.Key).toEqual({ pk: "TENANT#t", sk: "JOB#20261003T140000Z-0000aaaa" });
    expect(u.ConditionExpression).toBe("attribute_exists(pk)");
    expect(u.UpdateExpression).toContain("#status");

    ddb.on(QueryCommand).resolves({
      Items: [{ ...job, status: "done", pk: "TENANT#t", sk: "JOB#20261003T140000Z-0000aaaa" }],
    });
    const list = await store.listJobs("t", 5);
    const q = ddb.commandCalls(QueryCommand).at(-1)!.args[0].input;
    expect(q.ScanIndexForward).toBe(false);
    expect(q.Limit).toBe(5);
    expect(q.KeyConditionExpression).toContain("begins_with");
    expect(list[0]!.jobId).toBe(job.jobId);
    expect(list[0]!.counts).toEqual({ files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 });
  });

  it("listJobs defaults missing counts to zeros via toJob", async () => {
    ddb.on(QueryCommand).resolves({
      Items: [
        {
          pk: "TENANT#t",
          sk: "JOB#20261003T140000Z-0000aaaa",
          jobId: "20261003T140000Z-0000aaaa",
          type: "export",
          vaultId: "v",
          status: "queued",
          createdAt: "x",
          updatedAt: "x",
          key: "k",
        },
      ],
    });
    const list = await store.listJobs("t", 10);
    expect(list[0]!.counts).toEqual({ files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 });
  });
});
