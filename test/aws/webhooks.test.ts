import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Webhook } from "standardwebhooks";
import { assertPublicHttpsUrl, deliver, signedPost, WebhookUrlError } from "../../src/aws/webhooks.js";
import type { Subscription } from "../../src/aws/subscriptions-store.js";

function testSecret(): string {
  return "whsec_" + randomBytes(32).toString("base64");
}

interface CapturedRequest {
  headers: Record<string, string>;
  body: string;
}

interface TestServer {
  url: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

function startServer(respond: (req: IncomingMessage, res: import("node:http").ServerResponse) => void): Promise<TestServer> {
  return new Promise((resolve) => {
    const requests: CapturedRequest[] = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === "string") headers[k] = v;
        }
        requests.push({ headers, body: Buffer.concat(chunks).toString("utf8") });
        respond(req, res);
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/hook`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

describe("assertPublicHttpsUrl", () => {
  it("rejects non-https URLs", async () => {
    await expect(assertPublicHttpsUrl("http://x")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects localhost", async () => {
    await expect(assertPublicHttpsUrl("https://localhost")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects a subdomain of .localhost", async () => {
    await expect(assertPublicHttpsUrl("https://foo.localhost")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects .local and .internal hostnames", async () => {
    await expect(assertPublicHttpsUrl("https://box.local")).rejects.toThrow(WebhookUrlError);
    await expect(assertPublicHttpsUrl("https://svc.internal")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects loopback IPv4 literal", async () => {
    await expect(assertPublicHttpsUrl("https://127.0.0.1")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects private IPv4 literal (10/8)", async () => {
    await expect(assertPublicHttpsUrl("https://10.0.0.1")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects private IPv4 literal (192.168/16)", async () => {
    await expect(assertPublicHttpsUrl("https://192.168.1.1")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects private IPv4 literal (172.16/12)", async () => {
    await expect(assertPublicHttpsUrl("https://172.16.5.5")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects CGNAT IPv4 literal (100.64/10)", async () => {
    await expect(assertPublicHttpsUrl("https://100.64.0.1")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects metadata link-local IPv4 literal", async () => {
    await expect(assertPublicHttpsUrl("https://169.254.169.254")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects IPv6 loopback literal", async () => {
    await expect(assertPublicHttpsUrl("https://[::1]")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects IPv6 unique-local literal (fc00::/7)", async () => {
    await expect(assertPublicHttpsUrl("https://[fd00::1]")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects IPv6 link-local literal (fe80::/10)", async () => {
    await expect(assertPublicHttpsUrl("https://[fe80::1]")).rejects.toThrow(WebhookUrlError);
  });

  it("rejects IPv4-mapped IPv6 literal pointing at a private address", async () => {
    await expect(assertPublicHttpsUrl("https://[::ffff:127.0.0.1]")).rejects.toThrow(WebhookUrlError);
  });

  it("accepts a public hostname (DNS lookup mocked to a public IP)", async () => {
    await expect(
      assertPublicHttpsUrl("https://example.com", {
        lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects a hostname that resolves to a private address", async () => {
    await expect(
      assertPublicHttpsUrl("https://sneaky.example.com", {
        lookup: async () => [{ address: "10.1.2.3", family: 4 }],
      }),
    ).rejects.toThrow(WebhookUrlError);
  });
});

describe("signedPost", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("sets the standard webhook headers and produces a verifiable signature", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });

    const secret = testSecret();
    const body = JSON.stringify({ hello: "world" });
    const result = await signedPost(server.url, secret, "msg-1", body, { "X-Extra": "yes" });

    expect(result.status).toBe(200);
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0]!;

    expect(req.headers["webhook-id"]).toBe("msg-1");
    expect(req.headers["webhook-timestamp"]).toMatch(/^\d+$/);
    expect(req.headers["webhook-signature"]).toMatch(/^v1,/);
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["x-extra"]).toBe("yes");
    expect(req.body).toBe(body);

    // The signature must verify with the same library used by consumers of
    // Standard Webhooks deliveries.
    const wh = new Webhook(secret);
    expect(() => wh.verify(req.body, req.headers)).not.toThrow();
  });

  it("does not follow redirects", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(302, { location: "https://evil.example.com" });
      res.end();
    });

    const secret = testSecret();
    const result = await signedPost(server.url, secret, "msg-2", "{}");
    expect(result.status).not.toBe(200);
    expect(result.status).toBeGreaterThanOrEqual(300);
  });
});

describe("deliver", () => {
  let server: TestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  function makeSub(url: string, secret: string): Subscription {
    return {
      pk: "TENANT#matt",
      sk: "SUB#test-sub",
      key: "key",
      name: "note.changed",
      arguments: {},
      url,
      secret,
      refreshBefore: new Date().toISOString(),
      createdAt: new Date().toISOString(),
      ttl: Math.floor(Date.now() / 1000) + 1000,
    };
  }

  it("carries the subscription id on every delivery, like the verification request", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end("{}");
    });

    const secret = testSecret();
    const sub = makeSub(server.url, secret);
    const result = await deliver(sub, {
      eventId: "evt-1",
      name: "note.changed",
      timestamp: new Date().toISOString(),
      data: { path: "Daily/x.md", kind: "created" },
      cursor: null,
    });

    expect(result).toBe("ok");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers["x-mcp-subscription-id"]).toBe("test-sub");
    expect(server.requests[0]!.headers["webhook-id"]).toBe("evt-1");
  });

  it("stops immediately on 410 (no retry)", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(410);
      res.end();
    });

    const secret = testSecret();
    const sub = makeSub(server.url, secret);
    const result = await deliver(sub, {
      eventId: "evt-1",
      name: "note.changed",
      timestamp: new Date().toISOString(),
      data: { path: "a.md", kind: "updated" },
      cursor: null,
    });

    expect(result).toBe("gone");
    expect(server.requests).toHaveLength(1);
  });

  it("returns ok and sets webhook-id to the eventId on success", async () => {
    server = await startServer((_req, res) => {
      res.writeHead(200);
      res.end();
    });

    const secret = testSecret();
    const sub = makeSub(server.url, secret);
    const result = await deliver(sub, {
      eventId: "evt-2",
      name: "note.changed",
      timestamp: new Date().toISOString(),
      data: { path: "a.md", kind: "created" },
      cursor: null,
    });

    expect(result).toBe("ok");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.headers["webhook-id"]).toBe("evt-2");
  });
});
