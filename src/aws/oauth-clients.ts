// Which OAuth clients hold a live refresh token for an email. Reads the OAuth
// table's REFRESH#<token> rows (email, clientId, scope, createdAt) with a
// filtered Scan: the table holds tens of rows today, and a GSI can come when
// revocation arrives. Token values never leave this module.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { ClientRegistryLike, ConnectedClient } from "../mcp/deps.js";
import { cimdCacheKey } from "../oauth/cimd.js";

/** Human name for a client id: the DCR-registered name, else a CIMD url's host+path, else the id. */
export function displayNameFor(clientId: string, registeredName: string | null): string {
  if (registeredName && registeredName.trim().length > 0) return registeredName.trim();
  try {
    const url = new URL(clientId);
    if (url.protocol === "https:" || url.protocol === "http:") return `${url.host}${url.pathname}`;
  } catch {
    // not a url
  }
  return clientId;
}

export class OAuthClientRegistry implements ClientRegistryLike {
  constructor(
    private readonly tableName: string = process.env.OAUTH_TABLE ?? "",
    private readonly client: DynamoDBDocumentClient = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 2 })),
  ) {}

  /** A DCR client's registered name, or a CIMD client's cached `client_name`, or null. */
  private async registeredNameFor(clientId: string): Promise<string | null> {
    const isUrl = /^https?:\/\//.test(clientId);
    const key = isUrl ? { pk: cimdCacheKey(clientId), sk: "DOC" } : { pk: `CLIENT#${clientId}`, sk: "CLIENT" };
    const row = await this.client.send(new GetCommand({ TableName: this.tableName, Key: key }));
    const item = row?.Item;
    if (!item) return null;
    if (isUrl) {
      const doc = item.doc as { client_name?: unknown } | undefined;
      return typeof doc?.client_name === "string" ? doc.client_name : null;
    }
    return typeof item.clientName === "string" ? item.clientName : null;
  }

  async listClients(email: string): Promise<ConnectedClient[]> {
    const groups = new Map<string, { scope: string; sessions: number; first: number; last: number }>();
    let startKey: Record<string, unknown> | undefined;
    do {
      const res = await this.client.send(
        new ScanCommand({
          TableName: this.tableName,
          // Live tokens only: rotated rows keep a `consumedAt` for the reuse grace window and
          // expired rows linger until DynamoDB's TTL sweep, neither is a session.
          FilterExpression: "begins_with(pk, :prefix) AND email = :email AND attribute_not_exists(consumedAt) AND #ttl > :now",
          ExpressionAttributeNames: { "#ttl": "ttl" },
          ExpressionAttributeValues: { ":prefix": "REFRESH#", ":email": email, ":now": Math.floor(Date.now() / 1000) },
          ExclusiveStartKey: startKey,
        }),
      );
      for (const item of res.Items ?? []) {
        const clientId = typeof item.clientId === "string" ? item.clientId : "";
        if (!clientId) continue;
        const createdAt = typeof item.createdAt === "number" ? item.createdAt : 0;
        const scope = typeof item.scope === "string" ? item.scope : "";
        const g = groups.get(clientId) ?? { scope, sessions: 0, first: createdAt, last: createdAt };
        g.sessions += 1;
        g.first = Math.min(g.first, createdAt);
        g.last = Math.max(g.last, createdAt);
        if (createdAt >= g.last) g.scope = scope;
        groups.set(clientId, g);
      }
      startKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
    } while (startKey);

    const clients: ConnectedClient[] = [];
    for (const [clientId, g] of groups) {
      const registeredName = await this.registeredNameFor(clientId);
      clients.push({
        clientId,
        name: displayNameFor(clientId, registeredName),
        scope: g.scope,
        sessions: g.sessions,
        firstSeen: new Date(g.first).toISOString(),
        lastSeen: new Date(g.last).toISOString(),
      });
    }
    return clients.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || a.clientId.localeCompare(b.clientId));
  }
}
