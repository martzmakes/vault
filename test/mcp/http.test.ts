import { beforeEach, describe, expect, it } from "vitest";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";
import { decodeEventBody, fromWebResponse, toWebRequest } from "../../src/mcp/http.js";

/** `fromWebResponse` always returns the structured shape, never the bare
 * `string` arm of the `APIGatewayProxyResultV2` union; narrow for the tests. */
async function buffer(res: Response): Promise<APIGatewayProxyStructuredResultV2> {
  return (await fromWebResponse(res)) as APIGatewayProxyStructuredResultV2;
}

function makeEvent(overrides: Partial<APIGatewayProxyEventV2> = {}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: "/mcp",
    rawQueryString: "",
    headers: {},
    requestContext: {
      accountId: "123456789012",
      apiId: "api-id",
      domainName: "vault.example.test",
      domainPrefix: "vault",
      http: { method: "POST", path: "/mcp", protocol: "HTTP/1.1", sourceIp: "1.2.3.4", userAgent: "test" },
      requestId: "req-1",
      routeKey: "$default",
      stage: "$default",
      time: "01/Jan/2026:00:00:00 +0000",
      timeEpoch: 1735689600000,
    },
    isBase64Encoded: false,
    ...overrides,
  };
}

describe("toWebRequest", () => {
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example.test";
  });

  it("builds the URL from PUBLIC_HOST + rawPath + rawQueryString", async () => {
    const event = makeEvent({ rawPath: "/mcp", rawQueryString: "foo=bar&baz=qux" });
    const req = toWebRequest(event);
    expect(req.url).toBe("https://vault.example.test/mcp?foo=bar&baz=qux");
  });

  it("omits the query string entirely when rawQueryString is empty", () => {
    const event = makeEvent({ rawPath: "/mcp", rawQueryString: "" });
    const req = toWebRequest(event);
    expect(req.url).toBe("https://vault.example.test/mcp");
  });

  it("passes through lowercase Function URL header keys", () => {
    const event = makeEvent({
      headers: { "content-type": "application/json", authorization: "Bearer abc123" },
    });
    const req = toWebRequest(event);
    expect(req.headers.get("content-type")).toBe("application/json");
    expect(req.headers.get("authorization")).toBe("Bearer abc123");
  });

  it("decodes a base64-encoded body", async () => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const event = makeEvent({
      headers: { "content-type": "application/json" },
      body: Buffer.from(payload, "utf-8").toString("base64"),
      isBase64Encoded: true,
    });
    const req = toWebRequest(event);
    expect(await req.text()).toBe(payload);
  });

  it("passes through a plain-text (non-base64) body unchanged", async () => {
    const payload = JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" });
    const event = makeEvent({
      headers: { "content-type": "application/json" },
      body: payload,
      isBase64Encoded: false,
    });
    const req = toWebRequest(event);
    expect(await req.text()).toBe(payload);
  });

  it("carries the HTTP method from requestContext.http.method", () => {
    const event = makeEvent({
      requestContext: {
        ...makeEvent().requestContext,
        http: { method: "GET", path: "/mcp", protocol: "HTTP/1.1", sourceIp: "1.2.3.4", userAgent: "test" },
      },
    });
    const req = toWebRequest(event);
    expect(req.method).toBe("GET");
  });
});

describe("decodeEventBody", () => {
  it("returns undefined when there is no body", () => {
    expect(decodeEventBody(makeEvent({ body: undefined }))).toBeUndefined();
  });

  it("base64-decodes when isBase64Encoded is true", () => {
    const event = makeEvent({ body: Buffer.from("hello", "utf-8").toString("base64"), isBase64Encoded: true });
    expect(decodeEventBody(event)).toBe("hello");
  });

  it("passes through as-is when isBase64Encoded is false", () => {
    const event = makeEvent({ body: "hello", isBase64Encoded: false });
    expect(decodeEventBody(event)).toBe("hello");
  });
});

describe("fromWebResponse", () => {
  it("buffers a JSON response body as text with isBase64Encoded false", async () => {
    const res = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const result = await buffer(res);
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(false);
    expect(result.body).toBe(JSON.stringify({ ok: true }));
    expect(result.headers?.["content-type"]).toBe("application/json");
  });

  it("base64-encodes a non-text-like response body", async () => {
    const bytes = new Uint8Array([0, 1, 2, 3, 255]);
    const res = new Response(bytes, {
      status: 200,
      headers: { "content-type": "application/octet-stream" },
    });
    const result = await buffer(res);
    expect(result.isBase64Encoded).toBe(true);
    expect(Buffer.from(result.body ?? "", "base64")).toEqual(Buffer.from(bytes));
  });

  it("preserves the response status code", async () => {
    const res = new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
    const result = await buffer(res);
    expect(result.statusCode).toBe(404);
  });
});
