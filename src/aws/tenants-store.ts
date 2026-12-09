// DynamoDB-backed tenant registry and metering counters, plus vault rows.
// Table: TENANTS_TABLE, pk = TENANT#<tenantId>, sk =
//   META                      the tenant's plan, unmetered flag, overrides, defaultVaultId
//   USAGE#<yyyy-mm>           atomic monthly counters (UsageCounters fields)
//   RATE#<clientKey>#<window> per-minute counters, expired by TTL
//   VAULT#<vaultId>           a vault's registry row (name, createdAt, updatedAt)
//   SETTINGS                  structured settings (TenantSettings), partial; defaults fill the rest
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { isPlanId, type EntitlementOverrides } from "../../lib/plans.js";
import type { TenantRecord, TenantSettings, TenantStoreLike, UsageCounters, UsageField } from "../mcp/deps.js";
import type { JobCounts, JobRecord, VaultRecord } from "../core/types.js";
import { JOB_TTL_SECONDS } from "../jobs/limits.js";

export function tenantPk(tenantId: string): string {
  return `TENANT#${tenantId}`;
}
export function metaSk(): string {
  return "META";
}
export function usageSk(month: string): string {
  return `USAGE#${month}`;
}
export function rateSk(clientKey: string, window: string): string {
  return `RATE#${clientKey}#${window}`;
}
export function vaultSk(vaultId: string): string {
  return `VAULT#${vaultId}`;
}
export function settingsSk(): string {
  return "SETTINGS";
}
export function jobSk(jobId: string): string {
  return `JOB#${jobId}`;
}
export function emptyUsage(): UsageCounters {
  return { agentOperations: 0, semanticSearches: 0, egressBytes: 0 };
}

function toCounts(value: unknown): JobCounts {
  const obj = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    files: n(obj.files),
    notes: n(obj.notes),
    attachments: n(obj.attachments),
    skipped: n(obj.skipped),
    bytes: n(obj.bytes),
  };
}

function toJob(item: Record<string, unknown>): JobRecord {
  return {
    jobId: String(item.jobId),
    type: item.type === "export" ? "export" : "import",
    vaultId: String(item.vaultId),
    status: (item.status as JobRecord["status"]) ?? "queued",
    createdAt: String(item.createdAt),
    updatedAt: String(item.updatedAt),
    key: String(item.key),
    filename: typeof item.filename === "string" ? item.filename : undefined,
    counts: toCounts(item.counts),
    error: typeof item.error === "string" ? item.error : undefined,
    textOnly: typeof item.textOnly === "boolean" ? item.textOnly : undefined,
  };
}

function toUsage(attrs: Record<string, unknown> | undefined): UsageCounters {
  const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return {
    agentOperations: n(attrs?.agentOperations),
    semanticSearches: n(attrs?.semanticSearches),
    egressBytes: n(attrs?.egressBytes),
  };
}

function toRecord(tenantId: string, item: Record<string, unknown>): TenantRecord {
  const now = new Date().toISOString();
  return {
    tenantId,
    plan: isPlanId(item.plan) ? item.plan : "free",
    unmetered: item.unmetered === true,
    overrides: (typeof item.overrides === "object" && item.overrides !== null ? item.overrides : {}) as EntitlementOverrides,
    email: typeof item.email === "string" ? item.email : null,
    createdAt: typeof item.createdAt === "string" ? item.createdAt : now,
    updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : now,
    defaultVaultId: typeof item.defaultVaultId === "string" ? item.defaultVaultId : null,
  };
}

export class TenantsStore implements TenantStoreLike {
  constructor(
    private readonly tableName: string = process.env.TENANTS_TABLE ?? "",
    // Metering fails open (see src/mcp/tools.ts meter()): a slow or unreachable
    // table must not slow down a paying user's tool call, so the default client
    // retries at most once more and gives up quickly rather than hanging on the
    // request path.
    private readonly client: DynamoDBDocumentClient = DynamoDBDocumentClient.from(
      new DynamoDBClient({
        maxAttempts: 2,
        requestHandler: new NodeHttpHandler({ requestTimeout: 1000, connectionTimeout: 500 }),
      }),
      { marshallOptions: { removeUndefinedValues: true } },
    ),
  ) {}

  async getTenant(tenantId: string): Promise<TenantRecord | null> {
    const res = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { pk: tenantPk(tenantId), sk: metaSk() } }),
    );
    return res.Item ? toRecord(tenantId, res.Item) : null;
  }

  async putTenant(record: TenantRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { pk: tenantPk(record.tenantId), sk: metaSk(), ...record },
      }),
    );
  }

  async getUsage(tenantId: string, month: string): Promise<UsageCounters> {
    const res = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { pk: tenantPk(tenantId), sk: usageSk(month) } }),
    );
    return toUsage(res.Item);
  }

  async incrementUsage(tenantId: string, month: string, field: UsageField, by = 1): Promise<UsageCounters> {
    const res = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: usageSk(month) },
        UpdateExpression: "ADD #f :by",
        ExpressionAttributeNames: { "#f": field },
        ExpressionAttributeValues: { ":by": by },
        ReturnValues: "ALL_NEW",
      }),
    );
    return toUsage(res.Attributes);
  }

  async incrementRate(tenantId: string, clientKey: string, window: string, ttlSeconds: number): Promise<number> {
    const res = await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: rateSk(clientKey, window) },
        UpdateExpression: "ADD #c :one SET #ttl = if_not_exists(#ttl, :ttl)",
        ExpressionAttributeNames: { "#c": "count", "#ttl": "ttl" },
        ExpressionAttributeValues: { ":one": 1, ":ttl": Math.floor(Date.now() / 1000) + ttlSeconds },
        ReturnValues: "ALL_NEW",
      }),
    );
    const count = res.Attributes?.count;
    return typeof count === "number" ? count : 0;
  }

  async listVaults(tenantId: string): Promise<VaultRecord[]> {
    const vaults: VaultRecord[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const res = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :v)",
          ExpressionAttributeValues: { ":pk": tenantPk(tenantId), ":v": "VAULT#" },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );

      for (const item of res.Items ?? []) {
        vaults.push({
          vaultId: String(item.vaultId),
          name: String(item.name),
          createdAt: String(item.createdAt),
          updatedAt: String(item.updatedAt),
        });
      }

      exclusiveStartKey = res.LastEvaluatedKey;
    } while (exclusiveStartKey);

    return vaults.sort((a, b) => a.name.localeCompare(b.name));
  }

  async putVault(tenantId: string, record: VaultRecord): Promise<void> {
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { pk: tenantPk(tenantId), sk: vaultSk(record.vaultId), ...record },
      }),
    );
  }

  async setDefaultVault(tenantId: string, vaultId: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: metaSk() },
        UpdateExpression: "SET defaultVaultId = :v, updatedAt = :now",
        ExpressionAttributeValues: { ":v": vaultId, ":now": new Date().toISOString() },
        ConditionExpression: "attribute_exists(pk)",
      }),
    );
  }

  async getSettings(tenantId: string): Promise<Partial<TenantSettings> | null> {
    const res = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { pk: tenantPk(tenantId), sk: settingsSk() } }),
    );
    if (!res.Item) return null;
    const item = res.Item as Record<string, unknown>;
    const out: Partial<TenantSettings> = {};
    if (typeof item.viewerLiveUpdates === "boolean") out.viewerLiveUpdates = item.viewerLiveUpdates;
    if (typeof item.viewerRefreshSeconds === "number") out.viewerRefreshSeconds = item.viewerRefreshSeconds;
    if (typeof item.viewerShareOpenNote === "boolean") out.viewerShareOpenNote = item.viewerShareOpenNote;
    return out;
  }

  async updateSettings(tenantId: string, patch: Partial<TenantSettings>): Promise<void> {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    const names: Record<string, string> = { "#u": "updatedAt" };
    const values: Record<string, unknown> = { ":now": new Date().toISOString() };
    const sets = ["#u = :now"];
    entries.forEach(([key, value], i) => {
      names[`#f${i}`] = key;
      values[`:v${i}`] = value;
      sets.push(`#f${i} = :v${i}`);
    });
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: settingsSk() },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: values,
      }),
    );
  }

  async putJob(tenantId: string, record: JobRecord): Promise<void> {
    const ttl = Math.floor(Date.now() / 1000) + JOB_TTL_SECONDS;
    await this.client.send(
      new PutCommand({
        TableName: this.tableName,
        Item: { pk: tenantPk(tenantId), sk: jobSk(record.jobId), ...record, ttl },
      }),
    );
  }

  async getJob(tenantId: string, jobId: string): Promise<JobRecord | null> {
    const res = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { pk: tenantPk(tenantId), sk: jobSk(jobId) } }),
    );
    return res.Item ? toJob(res.Item) : null;
  }

  async updateJob(
    tenantId: string,
    jobId: string,
    patch: Partial<Pick<JobRecord, "status" | "counts" | "error" | "textOnly" | "filename">>,
  ): Promise<void> {
    const names: Record<string, string> = {};
    const values: Record<string, unknown> = { ":updatedAt": new Date().toISOString() };
    const sets: string[] = ["updatedAt = :updatedAt"];

    for (const key of ["status", "counts", "error", "textOnly", "filename"] as const) {
      const value = patch[key];
      if (value === undefined) continue;
      names[`#${key}`] = key;
      values[`:${key}`] = value;
      sets.push(`#${key} = :${key}`);
    }

    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: jobSk(jobId) },
        UpdateExpression: `SET ${sets.join(", ")}`,
        ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
        ExpressionAttributeValues: values,
        ConditionExpression: "attribute_exists(pk)",
      }),
    );
  }

  async listJobs(tenantId: string, limit: number): Promise<JobRecord[]> {
    const res = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :j)",
        ExpressionAttributeValues: { ":pk": tenantPk(tenantId), ":j": "JOB#" },
        ScanIndexForward: false,
        Limit: limit,
      }),
    );
    return (res.Items ?? []).map(toJob);
  }
}
