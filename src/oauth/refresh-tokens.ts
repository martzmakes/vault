// Refresh-token rotation, kept in its own module (logic adapted unchanged
// from the author's earlier OAuth server) so the rotation behavior is
// unit-testable without
// standing up SSM/SES/etc.
//
// Tokens are opaque random strings; the DynamoDB row's existence + ttl is the
// validator. Rotation is single-use, but MCP connectors fire concurrent /
// retried token requests (observed upstream: triplets within the same
// second, multi-minute retry loops). Naive delete-on-use makes the
// duplicates fail with invalid_grant and permanently strands the client. We
// instead detect reuse and serve the same successor to every refresh inside
// a short grace window (RFC 6819 §5.2.2.3 reuse detection), then retire the
// token.
import {
  GetCommand,
  PutCommand,
  DeleteCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";

// Minimal surface so the real DynamoDBDocumentClient and the test fake both fit.
export interface DocClient {
  send(cmd: unknown): Promise<{ Item?: Record<string, unknown> }>;
}

export const REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60; // 90 days
// Concurrent/retried refreshes of the same token within this window all get
// the same successor instead of one winner + N stranded losers.
export const REFRESH_REUSE_GRACE_MS = 60_000;

export type RefreshIdentity = {
  email: string;
  clientId: string;
  scope: string;
};

export function randomRefreshToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Buffer.from(bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function issueRefreshToken(
  ddb: DocClient,
  table: string,
  email: string,
  clientId: string,
  scope: string,
  token: string = randomRefreshToken()
): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  await ddb.send(
    new PutCommand({
      TableName: table,
      Item: {
        pk: `REFRESH#${token}`,
        sk: "META",
        email,
        clientId,
        scope,
        createdAt: Date.now(),
        ttl: nowSeconds + REFRESH_TOKEN_TTL_SECONDS,
      },
    })
  );
  return token;
}

// Returns the caller identity plus the successor refresh token the client
// should persist. Null means the token is unusable (unknown/expired/retired).
export async function consumeRefreshToken(
  ddb: DocClient,
  table: string,
  token: string
): Promise<(RefreshIdentity & { rotatedRefreshToken: string }) | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: table,
      Key: { pk: `REFRESH#${token}`, sk: "META" },
    })
  );
  const row = res.Item;
  if (!row) return null;
  const ttl = typeof row.ttl === "number" ? row.ttl : 0;
  if (ttl < Math.floor(Date.now() / 1000)) {
    await ddb.send(
      new DeleteCommand({
        TableName: table,
        Key: { pk: `REFRESH#${token}`, sk: "META" },
      })
    );
    return null;
  }
  const identity: RefreshIdentity = {
    email: String(row.email || ""),
    clientId: String(row.clientId || ""),
    scope: String(row.scope || ""),
  };

  // Already rotated: idempotent inside the grace window (serve the same
  // successor to concurrent/retried requests), retired afterward.
  if (
    typeof row.rotatedRefreshToken === "string" &&
    typeof row.consumedAt === "number"
  ) {
    if (Date.now() - row.consumedAt < REFRESH_REUSE_GRACE_MS) {
      return { ...identity, rotatedRefreshToken: row.rotatedRefreshToken };
    }
    return null;
  }

  // First legitimate use. Claim the rotation with a conditional write so only
  // one concurrent caller mints the successor; the row is kept (not deleted)
  // with a short grace ttl so duplicates resolve to the same successor above.
  const successor = randomRefreshToken();
  const nowMs = Date.now();
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: table,
        Key: { pk: `REFRESH#${token}`, sk: "META" },
        UpdateExpression:
          "SET consumedAt = :now, rotatedRefreshToken = :succ, #ttl = :grace",
        ConditionExpression: "attribute_not_exists(consumedAt)",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":now": nowMs,
          ":succ": successor,
          ":grace":
            Math.floor(nowMs / 1000) +
            Math.ceil(REFRESH_REUSE_GRACE_MS / 1000),
        },
      })
    );
  } catch (err) {
    if ((err as { name?: string })?.name === "ConditionalCheckFailedException") {
      // Lost the rotate race — return the winner's successor.
      const re = await ddb.send(
        new GetCommand({
          TableName: table,
          Key: { pk: `REFRESH#${token}`, sk: "META" },
        })
      );
      const winner = re.Item?.rotatedRefreshToken;
      return typeof winner === "string"
        ? { ...identity, rotatedRefreshToken: winner }
        : null;
    }
    throw err;
  }
  await issueRefreshToken(
    ddb,
    table,
    identity.email,
    identity.clientId,
    identity.scope,
    successor
  );
  return { ...identity, rotatedRefreshToken: successor };
}
