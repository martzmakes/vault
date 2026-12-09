// DynamoDB-backed store for MCP events webhook subscriptions.
// Table: SUBSCRIPTIONS_TABLE, pk = TENANT#<tenantId>, sk = SUB#<subId>.
import { createHash, randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
} from "@aws-sdk/lib-dynamodb";

const REFRESH_BEFORE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const TTL_SECONDS = 8 * 24 * 60 * 60; // 8 days

export interface Subscription {
  pk: string; // TENANT#<tenantId>
  sk: string; // SUB#<subId>
  key: string; // sha256(name + JSON(arguments) + url)
  name: string;
  arguments: Record<string, unknown>;
  url: string;
  secret: string;
  refreshBefore: string; // ISO 8601, now + 7 days
  createdAt: string; // ISO 8601
  ttl: number; // epoch seconds, now + 8 days
}

/** Deterministic dedupe key for a (name, arguments, url) triple. */
export function subscriptionKey(name: string, args: Record<string, unknown>, url: string): string {
  return createHash("sha256").update(name + JSON.stringify(args ?? {}) + url, "utf8").digest("hex");
}

export function newSubscriptionId(): string {
  return randomUUID();
}

export function refreshBeforeIso(from: Date = new Date()): string {
  return new Date(from.getTime() + REFRESH_BEFORE_MS).toISOString();
}

export function ttlEpochSeconds(from: Date = new Date()): number {
  return Math.floor(from.getTime() / 1000) + TTL_SECONDS;
}

export function tenantPk(tenantId: string): string {
  return `TENANT#${tenantId}`;
}

export function subscriptionSk(id: string): string {
  return `SUB#${id}`;
}

export function subscriptionIdFromSk(sk: string): string {
  return sk.startsWith("SUB#") ? sk.slice("SUB#".length) : sk;
}

export class SubscriptionsStore {
  private readonly client: DynamoDBDocumentClient;
  private readonly tableName: string;

  constructor(tableName: string = process.env.SUBSCRIPTIONS_TABLE ?? "", client?: DynamoDBDocumentClient) {
    this.tableName = tableName;
    this.client = client ?? DynamoDBDocumentClient.from(new DynamoDBClient({}));
  }

  async put(sub: Subscription): Promise<void> {
    await this.client.send(new PutCommand({ TableName: this.tableName, Item: sub }));
  }

  async get(tenantId: string, id: string): Promise<Subscription | undefined> {
    const res = await this.client.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: subscriptionSk(id) },
      }),
    );
    return res.Item as Subscription | undefined;
  }

  async delete(tenantId: string, id: string): Promise<void> {
    await this.client.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { pk: tenantPk(tenantId), sk: subscriptionSk(id) },
      }),
    );
  }

  async listByTenant(tenantId: string): Promise<Subscription[]> {
    const items: Subscription[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;
    do {
      const res = await this.client.send(
        new QueryCommand({
          TableName: this.tableName,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :skPrefix)",
          ExpressionAttributeValues: { ":pk": tenantPk(tenantId), ":skPrefix": "SUB#" },
          ExclusiveStartKey: exclusiveStartKey,
        }),
      );
      items.push(...((res.Items as Subscription[] | undefined) ?? []));
      exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (exclusiveStartKey);
    return items;
  }

  async findByKey(tenantId: string, key: string): Promise<Subscription | undefined> {
    const items = await this.listByTenant(tenantId);
    return items.find((item) => item.key === key);
  }
}
