import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { handleRequest, type ProbeStore, type ReceivedRequest } from "../../src/probe/receiver.js";

function makeEvent(overrides: Partial<APIGatewayProxyEventV2> & { method?: string } = {}): APIGatewayProxyEventV2 {
  const { method = "POST", ...rest } = overrides;
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/",
    rawQueryString: "",
    headers: {},
    requestContext: {
      accountId: "123456789012",
      apiId: "x",
      domainName: "x.lambda-url.us-east-1.on.aws",
      domainPrefix: "x",
      http: { method, path: "/", protocol: "HTTP/1.1", sourceIp: "1.2.3.4", userAgent: "test" },
      requestId: "r",
      routeKey: "$default",
      stage: "$default",
      time: "now",
      timeEpoch: 0,
    },
    isBase64Encoded: false,
    ...rest,
  } as APIGatewayProxyEventV2;
}

function makeStore(): ProbeStore & { items: ReceivedRequest[] } {
  const items: ReceivedRequest[] = [];
  return {
    items,
    async put(item) {
      items.push(item);
    },
  };
}

const NOW = new Date("2026-10-01T20:00:00.000Z");

describe("probe receiver", () => {
  it("echoes the verification challenge and records the signed request", async () => {
    const store = makeStore();
    const body = JSON.stringify({ type: "verification", challenge: "abc123" });
    const res = await handleRequest(
      makeEvent({
        body,
        headers: {
          "Webhook-Id": "msg_1",
          "Webhook-Timestamp": "1700000000",
          "Webhook-Signature": "v1,sig",
          "X-MCP-Subscription-Id": "sub_1",
          "Content-Type": "application/json",
          "User-Agent": "node",
        },
      }),
      store,
      NOW,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toEqual({ challenge: "abc123" });
    expect(store.items).toHaveLength(1);
    const item = store.items[0]!;
    expect(item.pk).toBe("RECV");
    expect(item.sk).toBe("2026-10-01T20:00:00.000Z#msg_1");
    expect(item.receivedAt).toBe("2026-10-01T20:00:00.000Z");
    expect(item.body).toBe(body);
    // Only the webhook-relevant headers are kept, lowercased.
    expect(item.headers).toEqual({
      "webhook-id": "msg_1",
      "webhook-timestamp": "1700000000",
      "webhook-signature": "v1,sig",
      "x-mcp-subscription-id": "sub_1",
      "content-type": "application/json",
    });
    // TTL is about a day out.
    expect(item.ttl).toBe(Math.floor(NOW.getTime() / 1000) + 24 * 60 * 60);
  });

  it("records an event delivery and acknowledges with an empty object", async () => {
    const store = makeStore();
    const body = JSON.stringify({ eventId: "evt_1", name: "note.changed", data: { path: "Probe/x.md", kind: "created" } });
    const res = await handleRequest(makeEvent({ body, headers: { "webhook-id": "evt_1" } }), store, NOW);
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toEqual({});
    expect(store.items[0]!.body).toBe(body);
  });

  it("decodes a base64-encoded body before storing it", async () => {
    const store = makeStore();
    const raw = JSON.stringify({ type: "verification", challenge: "zzz" });
    const res = await handleRequest(
      makeEvent({ body: Buffer.from(raw).toString("base64"), isBase64Encoded: true }),
      store,
      NOW,
    );
    expect(JSON.parse(res.body ?? "")).toEqual({ challenge: "zzz" });
    expect(store.items[0]!.body).toBe(raw);
  });

  it("rejects non-POST requests without storing anything", async () => {
    const store = makeStore();
    const res = await handleRequest(makeEvent({ method: "GET" }), store, NOW);
    expect(res.statusCode).toBe(405);
    expect(store.items).toHaveLength(0);
  });

  it("stores a non-JSON body but answers 400 so a malformed delivery is visible", async () => {
    const store = makeStore();
    const res = await handleRequest(makeEvent({ body: "not json", headers: { "webhook-id": "m" } }), store, NOW);
    expect(res.statusCode).toBe(400);
    expect(store.items).toHaveLength(1);
    expect(store.items[0]!.body).toBe("not json");
  });

  it("falls back to a generated id in the sort key when webhook-id is absent", async () => {
    const store = makeStore();
    await handleRequest(makeEvent({ body: "{}" }), store, NOW);
    expect(store.items[0]!.sk).toMatch(/^2026-10-01T20:00:00\.000Z#[0-9a-f-]{36}$/);
  });
});
