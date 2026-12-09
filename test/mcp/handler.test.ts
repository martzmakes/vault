import { beforeAll, describe, expect, it, vi } from "vitest";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";

process.env.PUBLIC_HOST = "vault.example.test";
process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
process.env.ALLOWED_EMAILS = "owner@example.com";

const { mintAccessToken } = await import("../../src/oauth/jwt.js");
const { handler, setDepsFactory } = await import("../../src/mcp/handler.js");
const { createFakeDeps } = await import("./fakes.js");
const { SERVER_INSTRUCTIONS } = await import("../../src/mcp/instructions.js");
import type { Deps } from "../../src/mcp/deps.js";

const SEED = {
  "Projects/Roadmap.md": ["---", "title: Roadmap", "---", "# Roadmap", "", "The plan.", ""].join("\n"),
  "Journal/2026-09-01.md": ["---", "title: 2026-09-01", "---", "# 2026-09-01", "", "Notes for today.", ""].join(
    "\n",
  ),
};

// createFakeDeps always seeds its default vault under tenant "tenant-1"; this
// suite's tokens are minted for tenant "matt", so give "matt" its own
// VAULT# row and default pointing at the same ("vault-1") stores the seed
// notes live in — deps.stores(vaultId) doesn't care which tenant asked.
const fakeDeps = createFakeDeps(SEED);
fakeDeps.tenants.setVault("matt", { vaultId: "vault-1", name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
fakeDeps.tenants.setTenant("matt", { plan: "pro", unmetered: true, defaultVaultId: "vault-1" });

const depsFactorySpy = vi.fn((_tenantId: string): Deps => fakeDeps.deps);

let token: string;

beforeAll(async () => {
  setDepsFactory(depsFactorySpy);
  token = await mintAccessToken({
    email: "owner@example.com",
    tenantId: "matt",
    scopes: ["mcp:read", "mcp:tools"],
  });
});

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

async function invoke(event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> {
  const result = await handler(event, {} as never, undefined as never);
  return result as APIGatewayProxyStructuredResultV2;
}

/** The modern per-request path answers as plain JSON (`responseMode: "json"`),
 * but the legacy (2025-era) stateless fallback always answers as a single
 * SSE `data:` frame regardless of that option. Parse either. */
function parseJsonRpcBody(result: APIGatewayProxyStructuredResultV2): any {
  const body = result.body ?? "{}";
  const contentType = result.headers?.["content-type"] ?? result.headers?.["Content-Type"] ?? "";
  if (typeof contentType === "string" && contentType.includes("event-stream")) {
    const dataLine = body
      .split("\n")
      .find((line) => line.startsWith("data:"));
    return JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : "{}");
  }
  return JSON.parse(body);
}

describe("handler", () => {
  it("server/discover (2026-07-28 envelope) returns capabilities.events and capabilities.extensions['openai/ui']", async () => {
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const event = makeEvent({
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "server/discover",
      },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(200);
    const parsed = parseJsonRpcBody(result);
    expect(parsed.result.capabilities.events).toEqual({});
    expect(parsed.result.capabilities.extensions["openai/ui"]).toEqual({});
    expect(parsed.result.capabilities.extensions["openai/settings"]).toEqual({ readTool: "get_settings", updateTool: "update_settings" });
    expect(parsed.result.capabilities.extensions["openai/mentions"]).toEqual({ searchTool: "search_mentions" });
    expect(parsed.result.capabilities.extensions["io.modelcontextprotocol/ui"]).toEqual({
      mimeTypes: ["text/html;profile=mcp-app"],
    });
    expect(parsed.result.instructions).toBe(SERVER_INSTRUCTIONS);
  });

  it("tools/call list_directory (through the same envelope path) returns structuredContent.folders", async () => {
    const body = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "list_directory",
        arguments: { path: "" },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const event = makeEvent({
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "list_directory",
      },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(200);
    const parsed = parseJsonRpcBody(result);
    expect(parsed.result.structuredContent.folders).toContain("Projects");
    expect(parsed.result.structuredContent.folders).toContain("Journal");
  });

  it("legacy initialize (no envelope) falls back and still carries capabilities.extensions", async () => {
    const body = {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "legacy-test-client", version: "1.0.0" },
      },
    };
    const event = makeEvent({
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(200);
    const parsed = parseJsonRpcBody(result);
    expect(parsed.result.capabilities.extensions["openai/ui"]).toEqual({});
    expect(parsed.result.capabilities.events).toEqual({});
    expect(parsed.result.instructions).toBe(SERVER_INSTRUCTIONS);
  });

  it("events/list returns note.changed", async () => {
    const body = { jsonrpc: "2.0", id: 4, method: "events/list" };
    const event = makeEvent({
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(200);
    const parsed = parseJsonRpcBody(result);
    expect(parsed.result.events[0].name).toBe("note.changed");
  });

  it("returns 401 with the exact WWW-Authenticate header and never constructs deps when unauthenticated", async () => {
    depsFactorySpy.mockClear();
    const body = { jsonrpc: "2.0", id: 5, method: "server/discover", params: {} };
    const event = makeEvent({
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(401);
    expect(result.headers?.["WWW-Authenticate"]).toBe(
      'Bearer resource_metadata="https://vault.example.test/.well-known/oauth-protected-resource"',
    );
    expect(JSON.parse(result.body ?? "{}")).toEqual({ error: "unauthorized" });
    expect(depsFactorySpy).not.toHaveBeenCalled();
  });

  it("returns 405 for a non-POST method", async () => {
    const event = makeEvent({
      requestContext: {
        ...makeEvent().requestContext,
        http: { method: "GET", path: "/mcp", protocol: "HTTP/1.1", sourceIp: "1.2.3.4", userAgent: "test" },
      },
    });
    const result = await invoke(event);
    expect(result.statusCode).toBe(405);
  });

  it("returns 404 for a path other than /mcp", async () => {
    const event = makeEvent({ rawPath: "/not-mcp" });
    const result = await invoke(event);
    expect(result.statusCode).toBe(404);
  });

  it("get_usage reports firstParty: true for a token whose client_id is the web app's CIMD url", async () => {
    const firstPartyToken = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read", "mcp:tools"],
      clientId: "https://vault.example.test/app/oauth-client.json",
    });
    const body = {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "get_usage",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const event = makeEvent({
      headers: {
        authorization: `Bearer ${firstPartyToken}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "get_usage",
      },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(200);
    const parsed = parseJsonRpcBody(result);
    expect(parsed.result.structuredContent.firstParty).toBe(true);
    expect(parsed.result.structuredContent.client).toBe("https://vault.example.test/app/oauth-client.json");
  });

  it("get_usage reports firstParty: false and client: null for a token without a client_id", async () => {
    const body = {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "get_usage",
        arguments: {},
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    };
    const event = makeEvent({
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "get_usage",
      },
      body: JSON.stringify(body),
    });

    const result = await invoke(event);
    expect(result.statusCode).toBe(200);
    const parsed = parseJsonRpcBody(result);
    expect(parsed.result.structuredContent.firstParty).toBe(false);
    expect(parsed.result.structuredContent.client).toBe(null);
  });
});

describe("delete_note confirmation (OpenAI form elicitation over 2026-07-28 multi-round-trip)", () => {
  const ELICIT_CAPS = { elicitation: { form: {} }, extensions: { "openai/elicitation": { form: {} } } };

  async function callDelete(id: number, path: string, clientCapabilities: Record<string, unknown>, inputResponses?: Record<string, unknown>) {
    const body = {
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "delete_note",
        arguments: { path },
        ...(inputResponses ? { inputResponses } : {}),
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    };
    const result = await invoke(
      makeEvent({
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "tools/call",
          "mcp-name": "delete_note",
        },
        body: JSON.stringify(body),
      }),
    );
    expect(result.statusCode).toBe(200);
    return parseJsonRpcBody(result);
  }

  it("first answers input_required with an empty core schema and the real form in _meta, then deletes once confirmed", async () => {
    await fakeDeps.vault.write("Scratch/Delete Me.md", "# Delete me\n");
    const first = await callDelete(41, "Scratch/Delete Me.md", ELICIT_CAPS);
    expect(first.result.resultType).toBe("input_required");
    const request = first.result.inputRequests.confirm_delete;
    expect(request.method).toBe("elicitation/create");
    expect(request.params.mode).toBe("form");
    expect(request.params.requestedSchema).toEqual({ type: "object", properties: {} });
    expect(request.params._meta["openai/elicitation"].requestedSchema.properties.confirm.type).toBe("boolean");
    expect(await fakeDeps.vault.read("Scratch/Delete Me.md")).not.toBeNull();

    const retry = await callDelete(42, "Scratch/Delete Me.md", ELICIT_CAPS, {
      confirm_delete: { action: "accept", content: { confirm: true } },
    });
    expect(retry.result.structuredContent.deleted).toBe(true);
    expect(await fakeDeps.vault.read("Scratch/Delete Me.md")).toBeNull();
  });

  it("keeps the note when the user declines", async () => {
    await fakeDeps.vault.write("Scratch/Keep Me.md", "# Keep me\n");
    const retry = await callDelete(43, "Scratch/Keep Me.md", ELICIT_CAPS, { confirm_delete: { action: "decline" } });
    expect(retry.result.structuredContent.deleted).toBe(false);
    expect(await fakeDeps.vault.read("Scratch/Keep Me.md")).not.toBeNull();
  });

  it("deletes immediately for a client with core form elicitation but not the OpenAI extension", async () => {
    await fakeDeps.vault.write("Scratch/Plain.md", "# Plain\n");
    const result = await callDelete(44, "Scratch/Plain.md", { elicitation: { form: {} } });
    expect(result.result.structuredContent.deleted).toBe(true);
  });
});

describe("patchDiscover", () => {
  it("adds capabilities.events and capabilities.extensions['openai/ui'] when a server/discover result lacks them", async () => {
    const { patchDiscover } = await import("../../src/mcp/discover-patch.js");
    const res = new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { supportedVersions: ["2026-07-28"], capabilities: {} } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const requestBody = { jsonrpc: "2.0", id: 1, method: "server/discover" };

    const patched = await patchDiscover(res, requestBody);
    const parsed = await patched.json();
    expect(parsed.result.capabilities.events).toEqual({});
    expect(parsed.result.capabilities.extensions["openai/ui"]).toEqual({});
  });

  it("mirrors every OpenAI extension under experimental for a legacy initialize result", async () => {
    const { patchDiscover } = await import("../../src/mcp/discover-patch.js");
    const res = new Response(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} } } }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
    const patched = await patchDiscover(res, { jsonrpc: "2.0", id: 1, method: "initialize" });
    const parsed = await patched.json();
    for (const where of ["extensions", "experimental"]) {
      expect(parsed.result.capabilities[where]["openai/settings"]).toEqual({ readTool: "get_settings", updateTool: "update_settings" });
      expect(parsed.result.capabilities[where]["openai/mentions"]).toEqual({ searchTool: "search_mentions" });
      expect(parsed.result.capabilities[where]["openai/ui"]).toEqual({});
    }
  });

  it("leaves a non-discover, non-initialize response untouched", async () => {
    const { patchDiscover } = await import("../../src/mcp/discover-patch.js");
    const original = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    const res = new Response(original, { status: 200, headers: { "content-type": "application/json" } });

    const patched = await patchDiscover(res, { jsonrpc: "2.0", id: 1, method: "tools/call" });
    expect(await patched.text()).toBe(original);
  });

  it("leaves a non-JSON response untouched (e.g. the legacy SSE-formatted fallback)", async () => {
    const { patchDiscover } = await import("../../src/mcp/discover-patch.js");
    const original = 'event: message\ndata: {"result":{"capabilities":{}}}\n\n';
    const res = new Response(original, { status: 200, headers: { "content-type": "text/event-stream" } });

    const patched = await patchDiscover(res, { jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(await patched.text()).toBe(original);
  });
});
