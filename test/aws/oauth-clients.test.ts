import { beforeEach, describe, expect, it } from "vitest";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import { OAuthClientRegistry, displayNameFor } from "../../src/aws/oauth-clients.js";
import { cimdCacheKey } from "../../src/oauth/cimd.js";

const ddb = mockClient(DynamoDBDocumentClient);

describe("OAuthClientRegistry", () => {
  beforeEach(() => ddb.reset());
  const registry = () => new OAuthClientRegistry("OAuthTableTest", DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })));

  it("groups refresh rows by client, counts sessions, tracks first/last seen, names DCR clients from CLIENT# rows", async () => {
    ddb.on(ScanCommand).resolves({
      Items: [
        { pk: "REFRESH#a", sk: "META", email: "m@x.io", clientId: "dcr-1", scope: "mcp:read mcp:tools", createdAt: 1_000_000 },
        { pk: "REFRESH#b", sk: "META", email: "m@x.io", clientId: "dcr-1", scope: "mcp:read mcp:tools", createdAt: 2_000_000 },
        { pk: "REFRESH#c", sk: "META", email: "m@x.io", clientId: "https://vault.example/app/oauth-client.json", scope: "mcp:read", createdAt: 3_000_000 },
      ],
    });
    // The Scan filter must exclude rotated (consumedAt) and expired (ttl in the past) rows server-side;
    // the mock returns only live rows because the filter is what we assert on below.
    ddb.on(GetCommand, { Key: { pk: "CLIENT#dcr-1", sk: "CLIENT" } }).resolves({ Item: { clientName: "Claude" } });
    const clients = await registry().listClients("m@x.io");
    expect(clients).toEqual([
      { clientId: "https://vault.example/app/oauth-client.json", name: "vault.example/app/oauth-client.json", scope: "mcp:read", sessions: 1, firstSeen: new Date(3_000_000).toISOString(), lastSeen: new Date(3_000_000).toISOString() },
      { clientId: "dcr-1", name: "Claude", scope: "mcp:read mcp:tools", sessions: 2, firstSeen: new Date(1_000_000).toISOString(), lastSeen: new Date(2_000_000).toISOString() },
    ]);
    const scan = ddb.commandCalls(ScanCommand)[0].args[0].input;
    expect(scan).toMatchObject({
      TableName: "OAuthTableTest",
      FilterExpression: "begins_with(pk, :prefix) AND email = :email AND attribute_not_exists(consumedAt) AND #ttl > :now",
      ExpressionAttributeNames: { "#ttl": "ttl" },
      ExpressionAttributeValues: { ":prefix": "REFRESH#", ":email": "m@x.io", ":now": expect.any(Number) },
    });
    const now = (scan.ExpressionAttributeValues as Record<string, number>)[":now"];
    expect(Math.abs(now - Math.floor(Date.now() / 1000))).toBeLessThan(5);
  });

  it("names a CIMD client from its cached metadata document's client_name", async () => {
    const url = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    ddb.on(ScanCommand).resolves({ Items: [{ pk: "REFRESH#a", sk: "META", email: "m@x.io", clientId: url, scope: "mcp:read", createdAt: 1 }] });
    ddb.on(GetCommand, { Key: { pk: cimdCacheKey(url), sk: "DOC" } }).resolves({ Item: { doc: { client_name: "Claude" } } });
    expect((await registry().listClients("m@x.io"))[0]?.name).toBe("Claude");
  });

  it("falls back to the client id when no CLIENT# row exists and the id is not a URL", async () => {
    ddb.on(ScanCommand).resolves({ Items: [{ pk: "REFRESH#a", sk: "META", email: "m@x.io", clientId: "opaque", scope: "mcp:read", createdAt: 1 }] });
    ddb.on(GetCommand).resolves({});
    expect((await registry().listClients("m@x.io"))[0]?.name).toBe("opaque");
  });

  it("returns [] for an email with no rows and follows Scan pagination", async () => {
    ddb.on(ScanCommand).resolvesOnce({ Items: [], LastEvaluatedKey: { pk: "x" } }).resolvesOnce({ Items: [] });
    expect(await registry().listClients("nobody@x.io")).toEqual([]);
    expect(ddb.commandCalls(ScanCommand)).toHaveLength(2);
  });

  it("displayNameFor shortens CIMD urls to host and path", () => {
    expect(displayNameFor("https://vault.example/app/oauth-client.json", null)).toBe("vault.example/app/oauth-client.json");
    expect(displayNameFor("dcr-1", "Claude")).toBe("Claude");
  });
});
