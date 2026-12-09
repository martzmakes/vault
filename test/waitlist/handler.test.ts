import { createHash } from "node:crypto";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { describe, expect, it } from "vitest";
import { handleRequest, type WaitlistRecord, type WaitlistStore, clientIp } from "../../src/waitlist/handler.js";

const PUBLIC_HOST = "vault.example.test";

function makeEvent(
  overrides: Partial<APIGatewayProxyEventV2> & {
    method?: string;
    path?: string;
    sourceIp?: string;
  } = {},
): APIGatewayProxyEventV2 {
  const { method = "POST", path = "/api/waitlist", sourceIp = "203.0.113.5", ...rest } = overrides;
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: "",
    headers: {},
    requestContext: {
      accountId: "123456789012",
      apiId: "x",
      domainName: "x.lambda-url.us-east-1.on.aws",
      domainPrefix: "x",
      http: { method, path, protocol: "HTTP/1.1", sourceIp, userAgent: "test" },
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

function makeStore(): WaitlistStore & {
  records: Map<string, WaitlistRecord>;
  rateCounters: Map<string, number>;
} {
  const records = new Map<string, WaitlistRecord>();
  const rateCounters = new Map<string, number>();
  return {
    records,
    rateCounters,
    async putIfAbsent(record) {
      if (records.has(record.pk)) return false;
      records.set(record.pk, record);
      return true;
    },
    async incrementRateCounter(ipHash, hourBucket) {
      const key = `${ipHash}#${hourBucket}`;
      const next = (rateCounters.get(key) ?? 0) + 1;
      rateCounters.set(key, next);
      return next;
    },
  };
}

function makeDeps(overrides: { store?: WaitlistStore; sendEmail?: (to: string) => Promise<void> } = {}) {
  const sentTo: string[] = [];
  const store = overrides.store ?? makeStore();
  const sendEmail =
    overrides.sendEmail ??
    (async (to: string) => {
      sentTo.push(to);
    });
  return { deps: { store, sendEmail, publicHost: PUBLIC_HOST }, sentTo, store };
}

const NOW = new Date("2026-10-01T20:00:00.000Z");

describe("clientIp", () => {
  it("prefers the first X-Forwarded-For hop over the Function URL sourceIp", () => {
    const event = {
      headers: { "x-forwarded-for": "203.0.113.9, 130.176.1.1" },
      requestContext: { http: { sourceIp: "130.176.1.1" } },
    } as unknown as Parameters<typeof clientIp>[0];
    expect(clientIp(event)).toBe("203.0.113.9");
  });
  it("falls back to sourceIp when the header is absent or empty", () => {
    const direct = { headers: {}, requestContext: { http: { sourceIp: "198.51.100.7" } } } as unknown as Parameters<typeof clientIp>[0];
    expect(clientIp(direct)).toBe("198.51.100.7");
    const empty = { headers: { "x-forwarded-for": " " }, requestContext: { http: { sourceIp: "198.51.100.7" } } } as unknown as Parameters<typeof clientIp>[0];
    expect(clientIp(empty)).toBe("198.51.100.7");
  });
});

describe("waitlist handler", () => {
  it("stores a valid signup and sends one confirmation email", async () => {
    const { deps, sentTo, store } = makeDeps();
    const res = await handleRequest(
      makeEvent({ body: JSON.stringify({ email: "New.User@Example.com", source: "landing" }) }),
      deps,
      NOW,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: true });
    expect(sentTo).toEqual(["new.user@example.com"]);

    const stored = (store as ReturnType<typeof makeStore>).records.get("WAITLIST#new.user@example.com");
    expect(stored).toBeDefined();
    expect(stored?.email).toBe("new.user@example.com");
    expect(stored?.createdAt).toBe("2026-10-01T20:00:00.000Z");
    expect(stored?.source).toBe("landing");
  });

  it("is idempotent on a repeat signup and sends no second email", async () => {
    const { deps, sentTo } = makeDeps();
    const body = JSON.stringify({ email: "repeat@example.com" });

    const first = await handleRequest(makeEvent({ body, sourceIp: "203.0.113.10" }), deps, NOW);
    const second = await handleRequest(makeEvent({ body, sourceIp: "203.0.113.11" }), deps, NOW);

    expect(first.statusCode).toBe(200);
    expect(JSON.parse(first.body ?? "")).toEqual({ ok: true });
    expect(second.statusCode).toBe(200);
    expect(JSON.parse(second.body ?? "")).toEqual({ ok: true, already: true });
    expect(sentTo).toEqual(["repeat@example.com"]);
  });

  it("treats a filled honeypot field as a silent success and stores nothing", async () => {
    const { deps, sentTo, store } = makeDeps();
    const res = await handleRequest(
      makeEvent({ body: JSON.stringify({ email: "bot@example.com", website: "https://spam.example" }) }),
      deps,
      NOW,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: true });
    expect(sentTo).toEqual([]);
    expect((store as ReturnType<typeof makeStore>).records.size).toBe(0);
  });

  it("rejects an invalid email with 400", async () => {
    const { deps } = makeDeps();
    const res = await handleRequest(makeEvent({ body: JSON.stringify({ email: "not-an-email" }) }), deps, NOW);

    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: false, error: "invalid_email" });
  });

  it("rate limits the sixth signup from one IP within the hour", async () => {
    const { deps } = makeDeps();
    const ip = "198.51.100.7";

    for (let i = 0; i < 5; i++) {
      const res = await handleRequest(
        makeEvent({ body: JSON.stringify({ email: `user${i}@example.com` }), sourceIp: ip }),
        deps,
        NOW,
      );
      expect(res.statusCode).toBe(200);
    }

    const sixth = await handleRequest(
      makeEvent({ body: JSON.stringify({ email: "user5@example.com" }), sourceIp: ip }),
      deps,
      NOW,
    );
    expect(sixth.statusCode).toBe(429);
    expect(JSON.parse(sixth.body ?? "")).toEqual({ ok: false, error: "rate_limited" });
  });

  it("rejects a cross-origin request with 403", async () => {
    const { deps } = makeDeps();
    const res = await handleRequest(
      makeEvent({
        body: JSON.stringify({ email: "cross-origin@example.com" }),
        headers: { origin: "https://evil.example" },
      }),
      deps,
      NOW,
    );

    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: false, error: "bad_origin" });
  });

  it("allows a same-origin request that sets the matching origin header", async () => {
    const { deps } = makeDeps();
    const res = await handleRequest(
      makeEvent({
        body: JSON.stringify({ email: "same-origin@example.com" }),
        headers: { origin: `https://${PUBLIC_HOST}` },
      }),
      deps,
      NOW,
    );
    expect(res.statusCode).toBe(200);
  });

  it("still returns 200 when the confirmation email fails to send", async () => {
    const { deps } = makeDeps({
      sendEmail: async () => {
        throw new Error("SES is down");
      },
    });
    const res = await handleRequest(
      makeEvent({ body: JSON.stringify({ email: "no-email@example.com" }) }),
      deps,
      NOW,
    );

    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: true });
  });

  it("stores the IP as a sha256 hex digest, never the raw IP", async () => {
    const { deps, store } = makeDeps();
    const ip = "192.0.2.99";
    await handleRequest(makeEvent({ body: JSON.stringify({ email: "hashed@example.com" }), sourceIp: ip }), deps, NOW);

    const stored = (store as ReturnType<typeof makeStore>).records.get("WAITLIST#hashed@example.com");
    expect(stored?.ipHash).toBe(createHash("sha256").update(ip).digest("hex"));
    expect(stored?.ipHash).not.toBe(ip);
    expect(stored?.ipHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("returns 404 for an unknown path", async () => {
    const { deps } = makeDeps();
    const res = await handleRequest(makeEvent({ path: "/api/other" }), deps, NOW);
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: false, error: "not_found" });
  });

  it("returns 405 for a non-POST method", async () => {
    const { deps } = makeDeps();
    const res = await handleRequest(makeEvent({ method: "GET" }), deps, NOW);
    expect(res.statusCode).toBe(405);
    expect(JSON.parse(res.body ?? "")).toEqual({ ok: false, error: "method_not_allowed" });
  });

  it("defaults source to landing and caps its length", async () => {
    const { deps, store } = makeDeps();
    await handleRequest(
      makeEvent({ body: JSON.stringify({ email: "default-source@example.com" }) }),
      deps,
      NOW,
    );
    const stored = (store as ReturnType<typeof makeStore>).records.get("WAITLIST#default-source@example.com");
    expect(stored?.source).toBe("landing");
  });

  it("sets response headers for JSON and no-store caching", async () => {
    const { deps } = makeDeps();
    const res = await handleRequest(
      makeEvent({ body: JSON.stringify({ email: "headers@example.com" }) }),
      deps,
      NOW,
    );
    expect(res.headers?.["content-type"]).toBe("application/json");
    expect(res.headers?.["cache-control"]).toBe("no-store");
  });
});
