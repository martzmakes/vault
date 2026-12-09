// Client ID Metadata Document resolution: the SSRF guard on this
// unauthenticated fetch, the response checks, and the DynamoDB cache.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import { isClientIdMetadataUrl, resolveClientIdMetadataDocument, type DocClient } from "../../src/oauth/cimd.js";

const CLIENT_ID = "https://client.example.com/oauth/client.json";
const DOC = {
  client_id: CLIENT_ID,
  client_name: "Example Client",
  redirect_uris: ["https://client.example.com/callback"],
};

class FakeDocClient implements DocClient {
  items = new Map<string, Record<string, unknown>>();
  puts = 0;
  async send(cmd: unknown): Promise<{ Item?: Record<string, unknown> }> {
    if (cmd instanceof GetCommand) {
      const k = cmd.input.Key as { pk: string; sk: string };
      return { Item: this.items.get(`${k.pk}|${k.sk}`) };
    }
    if (cmd instanceof PutCommand) {
      const item = cmd.input.Item as { pk: string; sk: string };
      this.items.set(`${item.pk}|${item.sk}`, item);
      this.puts++;
      return {};
    }
    throw new Error("unexpected command");
  }
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

let fetchMock: ReturnType<typeof vi.fn>;
let ddb: FakeDocClient;

beforeEach(() => {
  ddb = new FakeDocClient();
  fetchMock = vi.fn(async () => jsonResponse(DOC));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isClientIdMetadataUrl", () => {
  it("only treats https:// client_ids as metadata URLs", () => {
    expect(isClientIdMetadataUrl(CLIENT_ID)).toBe(true);
    expect(isClientIdMetadataUrl("HTTPS://client.example.com/x")).toBe(true);
    expect(isClientIdMetadataUrl("http://client.example.com/x")).toBe(false);
    expect(isClientIdMetadataUrl("6ad6bfd5-5ec1-414f-abfd-b5ea35ef68c3")).toBe(false);
  });
});

describe("resolveClientIdMetadataDocument SSRF guard", () => {
  const rejected: Array<[string, string]> = [
    ["plain http", "http://client.example.com/client.json"],
    ["localhost", "https://localhost/client.json"],
    ["localhost with port", "https://localhost:8443/client.json"],
    ["uppercase localhost", "https://LOCALHOST/client.json"],
    ["*.localhost", "https://evil.localhost/client.json"],
    ["dotted-quad loopback", "https://127.0.0.1/client.json"],
    ["unspecified v4", "https://0.0.0.0/client.json"],
    ["metadata service", "https://169.254.169.254/latest/meta-data"],
    ["private v4", "https://10.0.0.1/client.json"],
    ["decimal v4", "https://2130706433/client.json"],
    ["hex v4", "https://0x7f000001/client.json"],
    ["octal v4", "https://0177.0.0.1/client.json"],
    ["short v4", "https://127.1/client.json"],
    ["mixed-radix v4", "https://0x7f.0.0.01/client.json"],
    ["v6 loopback", "https://[::1]/client.json"],
    ["v4-mapped v6", "https://[::ffff:127.0.0.1]/client.json"],
    ["unique-local v6", "https://[fd00::1]/client.json"],
    ["not a URL", "https://"],
  ];

  for (const [label, url] of rejected) {
    it(`rejects ${label} (${url}) without fetching`, async () => {
      expect(await resolveClientIdMetadataDocument(ddb, "t", url)).toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(ddb.puts).toBe(0);
    });
  }

  it("refuses to follow redirects (fetch is called with redirect: 'error')", async () => {
    fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => {
      expect(init.redirect).toBe("error");
      throw new TypeError("fetch failed: unexpected redirect");
    });
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ddb.puts).toBe(0);
  });

  it("rejects a 3xx response even if one is surfaced", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: "https://127.0.0.1/client.json" } }),
    );
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
  });
});

describe("resolveClientIdMetadataDocument response checks", () => {
  it("accepts a valid https document and returns only the known fields", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...DOC, logo_uri: "https://client.example.com/logo.png", extra: "ignored" }));
    const doc = await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID);
    expect(doc).toEqual({ ...DOC, logo_uri: "https://client.example.com/logo.png" });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(CLIENT_ID);
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("rejects a document whose client_id does not match the URL", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...DOC, client_id: "https://other.example.com/client.json" }));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
  });

  it("rejects a document without a redirect_uris string array", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ client_id: CLIENT_ID, redirect_uris: [1, 2] }));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
  });

  it("rejects a non-JSON content type", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(DOC, { headers: { "content-type": "text/html" } }));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
  });

  it("rejects a non-2xx status", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(DOC, { status: 404 }));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
  });

  it("rejects a body over 64 KB", async () => {
    const huge = JSON.stringify({ ...DOC, client_name: "x".repeat(70 * 1024) });
    fetchMock.mockResolvedValueOnce(jsonResponse(huge));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
    expect(ddb.puts).toBe(0);
  });

  it("rejects malformed JSON", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse("{not json"));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
  });
});

describe("resolveClientIdMetadataDocument cache", () => {
  it("caches a resolved document and serves the next lookup without fetching", async () => {
    const first = await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID);
    expect(first).toEqual(DOC);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(ddb.puts).toBe(1);

    const cachedRow = [...ddb.items.values()][0] as { pk: string; sk: string; ttl: number };
    expect(cachedRow.pk).toMatch(/^CLIENTDOC#[0-9a-f]{64}$/);
    expect(cachedRow.sk).toBe("DOC");
    const now = Math.floor(Date.now() / 1000);
    expect(cachedRow.ttl).toBeGreaterThan(now + 3500);
    expect(cachedRow.ttl).toBeLessThanOrEqual(now + 3600);

    const second = await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID);
    expect(second).toEqual(DOC);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache failures", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(DOC, { status: 500 }));
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toBeNull();
    expect(ddb.puts).toBe(0);
    expect(await resolveClientIdMetadataDocument(ddb, "t", CLIENT_ID)).toEqual(DOC);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
