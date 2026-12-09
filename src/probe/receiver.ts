// Webhook receiver for the live `events/subscribe` check (deployed by
// lib/events-probe-stack.ts, driven by scripts/e2e-events.ts).
//
// It does two things and nothing else: records every POST it gets (the
// Standard Webhooks headers plus the raw body) in DynamoDB, and answers a
// `{ type: "verification", challenge }` handshake by echoing the challenge.
// It deliberately does not verify signatures: the e2e script holds the
// subscription secret and verifies the stored requests itself, so the
// probe stack never needs to know it.
import { randomUUID } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";

export const PROBE_PK = "RECV";
const TTL_SECONDS = 24 * 60 * 60;

/** Headers worth keeping from a delivery, in lowercase. */
export const CAPTURED_HEADERS = [
  "webhook-id",
  "webhook-timestamp",
  "webhook-signature",
  "x-mcp-subscription-id",
  "content-type",
] as const;

export interface ReceivedRequest {
  pk: typeof PROBE_PK;
  /** `<receivedAt ISO>#<webhook-id>` so a sort-key range query returns deliveries in arrival order. */
  sk: string;
  receivedAt: string;
  headers: Record<string, string>;
  body: string;
  ttl: number;
}

export interface ProbeStore {
  put(item: ReceivedRequest): Promise<void>;
}

function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return { statusCode, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

export async function handleRequest(
  event: APIGatewayProxyEventV2,
  store: ProbeStore,
  now: Date = new Date(),
): Promise<APIGatewayProxyStructuredResultV2> {
  if (event.requestContext.http.method !== "POST") {
    return json(405, { error: "method not allowed" });
  }

  const body = event.isBase64Encoded
    ? Buffer.from(event.body ?? "", "base64").toString("utf8")
    : (event.body ?? "");

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    const lower = name.toLowerCase();
    if (typeof value === "string" && (CAPTURED_HEADERS as readonly string[]).includes(lower)) {
      headers[lower] = value;
    }
  }

  const receivedAt = now.toISOString();
  await store.put({
    pk: PROBE_PK,
    sk: `${receivedAt}#${headers["webhook-id"] ?? randomUUID()}`,
    receivedAt,
    headers,
    body,
    ttl: Math.floor(now.getTime() / 1000) + TTL_SECONDS,
  });

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return json(400, { error: "body is not JSON" });
  }

  const challenge = (parsed as { type?: unknown; challenge?: unknown } | null)?.challenge;
  if ((parsed as { type?: unknown } | null)?.type === "verification" && typeof challenge === "string") {
    return json(200, { challenge });
  }

  return json(200, {});
}

function defaultStore(): ProbeStore {
  const tableName = process.env.PROBE_TABLE ?? "";
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return {
    put: async (item) => {
      await client.send(new PutCommand({ TableName: tableName, Item: item }));
    },
  };
}

let store: ProbeStore | undefined;

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
  store ??= defaultStore();
  return handleRequest(event, store);
};
