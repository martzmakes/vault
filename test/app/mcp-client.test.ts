import { describe, expect, it, vi } from "vitest";
import {
  AuthRequiredError,
  createFetchCallTool,
  VaultClient,
  VaultToolError,
  type ToolResult,
} from "../../app/shared/mcp-client.js";

interface RecordedRequest {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body: any;
}

function headersToObject(init: RequestInit | undefined): Record<string, string> {
  const headers = init?.headers;
  if (!headers) return {};
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((v, k) => (out[k.toLowerCase()] = v));
    return out;
  }
  const entries = Array.isArray(headers) ? headers : Object.entries(headers as Record<string, string>);
  for (const [k, v] of entries) out[k.toLowerCase()] = v;
  return out;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function rpcSuccess(id: number, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function okToolResult(structuredContent: unknown): ToolResult {
  return { content: [{ type: "text", text: "ok" }], structuredContent };
}

describe("createFetchCallTool envelope", () => {
  it("sends the exact headers and params._meta that scripts/e2e.ts sends", async () => {
    const requests: RecordedRequest[] = [];
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        method: init?.method,
        headers: headersToObject(init),
        body: JSON.parse(String(init?.body)),
      });
      return jsonResponse(200, rpcSuccess(requests.length, okToolResult({ folders: [], notes: [] })));
    });

    const call = createFetchCallTool({
      mcpUrl: "https://vault.example.com/mcp",
      getAccessToken: () => "access-token-1",
      refreshAccessToken: async () => null,
      fetchImpl,
    });

    await call("list_directory", { path: "" });

    expect(requests).toHaveLength(1);
    const req = requests[0];
    expect(req.url).toBe("https://vault.example.com/mcp");
    expect(req.method).toBe("POST");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers["accept"]).toBe("application/json");
    expect(req.headers["authorization"]).toBe("Bearer access-token-1");
    expect(req.headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(req.headers["mcp-method"]).toBe("tools/call");
    expect(req.headers["mcp-name"]).toBe("list_directory");

    expect(req.body.jsonrpc).toBe("2.0");
    expect(typeof req.body.id).toBe("number");
    expect(req.body.method).toBe("tools/call");
    expect(req.body.params.name).toBe("list_directory");
    expect(req.body.params.arguments).toEqual({ path: "" });
    expect(req.body.params._meta).toEqual({
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    });
  });

  it("retries once on a 401 with a refreshed token, then succeeds", async () => {
    let call401Seen = false;
    const authHeaders: string[] = [];
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = headersToObject(init);
      authHeaders.push(headers["authorization"]);
      if (!call401Seen) {
        call401Seen = true;
        return new Response("", { status: 401 });
      }
      return jsonResponse(200, rpcSuccess(1, okToolResult({ ok: true })));
    });

    let token = "expired-token";
    const refreshAccessToken = vi.fn(async () => {
      token = "fresh-token";
      return token;
    });

    const call = createFetchCallTool({
      mcpUrl: "https://vault.example.com/mcp",
      getAccessToken: () => token,
      refreshAccessToken,
      fetchImpl,
    });

    const result = await call("list_directory", {});
    expect(result.structuredContent).toEqual({ ok: true });
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(authHeaders).toEqual(["Bearer expired-token", "Bearer fresh-token"]);
  });

  it("throws AuthRequiredError when the retry also gets a 401", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 401 }));
    const refreshAccessToken = vi.fn(async () => "fresh-token");

    const call = createFetchCallTool({
      mcpUrl: "https://vault.example.com/mcp",
      getAccessToken: () => "expired-token",
      refreshAccessToken,
      fetchImpl,
    });

    await expect(call("list_directory", {})).rejects.toBeInstanceOf(AuthRequiredError);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("throws AuthRequiredError without a retry when refreshAccessToken returns null", async () => {
    const fetchImpl = vi.fn(async () => new Response("", { status: 401 }));
    const refreshAccessToken = vi.fn(async () => null);

    const call = createFetchCallTool({
      mcpUrl: "https://vault.example.com/mcp",
      getAccessToken: () => "expired-token",
      refreshAccessToken,
      fetchImpl,
    });

    await expect(call("list_directory", {})).rejects.toBeInstanceOf(AuthRequiredError);
    expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("throws VaultToolError('UNKNOWN', ...) on a JSON-RPC error response", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { jsonrpc: "2.0", id: 1, error: { code: -32000, message: "boom" } }),
    );

    const call = createFetchCallTool({
      mcpUrl: "https://vault.example.com/mcp",
      getAccessToken: () => "token",
      refreshAccessToken: async () => null,
      fetchImpl,
    });

    const err = await call("list_directory", {}).catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).code).toBe("UNKNOWN");
    expect((err as VaultToolError).message).toBe("boom");
  });

  it("throws VaultToolError('UPSTREAM_ERROR', ...) naming the status on a non-JSON error response (e.g. a CloudFront 504)", async () => {
    const fetchImpl = vi.fn(
      async () => new Response("<html><body>504 Gateway Timeout</body></html>", { status: 504, headers: { "content-type": "text/html" } }),
    );

    const call = createFetchCallTool({
      mcpUrl: "https://vault.example.com/mcp",
      getAccessToken: () => "token",
      refreshAccessToken: async () => null,
      fetchImpl,
    });

    const err = await call("semantic_search", { query: "q" }).catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).code).toBe("UPSTREAM_ERROR");
    expect((err as VaultToolError).message).toContain("504");
  });
});

function clientWithFetch(fetchImpl: typeof fetch): VaultClient {
  const call = createFetchCallTool({
    mcpUrl: "https://vault.example.com/mcp",
    getAccessToken: () => "token",
    refreshAccessToken: async () => null,
    fetchImpl,
  });
  return new VaultClient(call);
}

describe("VaultClient argument names and error mapping", () => {
  it("readNote sends path and heading", async () => {
    let seenArgs: any;
    const client = clientWithFetch(
      vi.fn(async (_input, init?: RequestInit) => {
        seenArgs = JSON.parse(String(init?.body)).params.arguments;
        return jsonResponse(
          200,
          rpcSuccess(1, okToolResult({ path: "a.md", content: "hi", headings: [], links: [] })),
        );
      }) as unknown as typeof fetch,
    );
    await client.readNote("a.md", "Intro");
    expect(seenArgs).toEqual({ path: "a.md", heading: "Intro" });
  });

  it("writeNote sends path, content, if_match", async () => {
    let seenArgs: any;
    const client = clientWithFetch(
      vi.fn(async (_input, init?: RequestInit) => {
        seenArgs = JSON.parse(String(init?.body)).params.arguments;
        return jsonResponse(200, rpcSuccess(1, okToolResult({ etag: "e2", index: {} })));
      }) as unknown as typeof fetch,
    );
    await client.writeNote("a.md", "hello", "e1");
    expect(seenArgs).toEqual({ path: "a.md", content: "hello", if_match: "e1" });
  });

  it("moveNote sends from and to", async () => {
    let seenArgs: any;
    const client = clientWithFetch(
      vi.fn(async (_input, init?: RequestInit) => {
        seenArgs = JSON.parse(String(init?.body)).params.arguments;
        return jsonResponse(200, rpcSuccess(1, okToolResult({ from: "a.md", to: "b.md", brokenLinksIn: [], index: {} })));
      }) as unknown as typeof fetch,
    );
    await client.moveNote("a.md", "b.md");
    expect(seenArgs).toEqual({ from: "a.md", to: "b.md" });
  });

  it("semanticSearch sends query and top_k", async () => {
    let seenArgs: any;
    const client = clientWithFetch(
      vi.fn(async (_input, init?: RequestInit) => {
        seenArgs = JSON.parse(String(init?.body)).params.arguments;
        return jsonResponse(200, rpcSuccess(1, okToolResult({ results: [] })));
      }) as unknown as typeof fetch,
    );
    await client.semanticSearch("walnut", 5);
    expect(seenArgs).toEqual({ query: "walnut", top_k: 5 });
  });

  const errorCodes: Array<{ code: string; fields: Record<string, unknown> }> = [
    { code: "INVALID_PATH", fields: { path: "/etc/passwd" } },
    { code: "NOT_FOUND", fields: { path: "a.md" } },
    { code: "ETAG_CONFLICT", fields: { path: "a.md", currentEtag: "e9" } },
    { code: "DESTINATION_EXISTS", fields: { from: "a.md", to: "b.md" } },
    { code: "HEADING_NOT_FOUND", fields: { path: "a.md", heading: "Nope", availableHeadings: ["Intro"] } },
    { code: "ACCESS_DENIED", fields: { path: "a.md" } },
    { code: "INDEX_UNAVAILABLE", fields: {} },
    { code: "UPSTREAM_ERROR", fields: { service: "s3" } },
    { code: "INVALID_ARGUMENT", fields: { path: "a" } },
    { code: "PLAN_REQUIRED", fields: { feature: "attachments", plan: "free", requiredPlan: "personal" } },
    { code: "TOO_LARGE", fields: { size: 6_000_000, maxBytes: 5_000_000 } },
  ];

  for (const { code, fields } of errorCodes) {
    it(`maps isError structuredContent.code ${code} to VaultToolError`, async () => {
      const structuredContent = { code, message: `${code} happened`, ...fields };
      const fetchImpl = vi.fn(async () =>
        jsonResponse(
          200,
          rpcSuccess(1, {
            content: [{ type: "text", text: `${code}: ${code} happened` }],
            isError: true,
            structuredContent,
          }),
        ),
      ) as unknown as typeof fetch;
      const client = clientWithFetch(fetchImpl);

      const err = await client.readNote("a.md").catch((e) => e);
      expect(err).toBeInstanceOf(VaultToolError);
      expect((err as VaultToolError).code).toBe(code);
      expect((err as VaultToolError).message).toBe(`${code} happened`);
      expect((err as VaultToolError).details).toEqual(structuredContent);
    });
  }

  it("falls back to content[0].text when structuredContent.message is absent", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        200,
        rpcSuccess(1, {
          content: [{ type: "text", text: "NOT_FOUND: note not found: a.md" }],
          isError: true,
          structuredContent: { code: "NOT_FOUND", path: "a.md" },
        }),
      ),
    ) as unknown as typeof fetch;
    const client = clientWithFetch(fetchImpl);

    const err = await client.readNote("a.md").catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).message).toBe("NOT_FOUND: note not found: a.md");
  });

  it("defaults to UNKNOWN when structuredContent.code is missing", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        200,
        rpcSuccess(1, {
          content: [{ type: "text", text: "something broke" }],
          isError: true,
          structuredContent: {},
        }),
      ),
    ) as unknown as typeof fetch;
    const client = clientWithFetch(fetchImpl);

    const err = await client.readNote("a.md").catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).code).toBe("UNKNOWN");
  });
});

describe("VaultClient.setVault", () => {
  it("adds the vault argument to every tool call once set, and omits it when null", async () => {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const client = new VaultClient(async (name, args) => {
      calls.push([name, args]);
      return { structuredContent: { vaults: [], defaultVaultId: null } };
    });
    await client.listDirectory("");
    client.setVault("v-1");
    await client.readNote("A.md");
    await client.listVaults();
    expect(calls[0]![1]).not.toHaveProperty("vault");
    expect(calls[1]![1]).toMatchObject({ vault: "v-1" });
    expect(calls[2]![1]).not.toHaveProperty("vault"); // tenant-level tools never send it
  });

  it("round-trips through getVault, and setVault(null) clears it again", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const client = new VaultClient(async (_name, args) => {
      calls.push(args);
      return { structuredContent: {} };
    });
    expect(client.getVault()).toBeNull();
    client.setVault("v-1");
    expect(client.getVault()).toBe("v-1");
    client.setVault(null);
    expect(client.getVault()).toBeNull();
    await client.listDirectory("");
    expect(calls[0]).not.toHaveProperty("vault");
  });
});

describe("VaultClient import/export job methods", () => {
  function recordingClient(): { client: VaultClient; calls: Array<[string, Record<string, unknown>]> } {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const client = new VaultClient(async (name, args) => {
      calls.push([name, args]);
      return { structuredContent: { ok: true } };
    });
    return { client, calls };
  }

  it("importBegin sends filename and omits it when absent", async () => {
    const { client, calls } = recordingClient();
    await client.importBegin("MyVault.zip");
    expect(calls[0]).toEqual(["import_begin", { filename: "MyVault.zip" }]);
    await client.importBegin();
    expect(calls[1]).toEqual(["import_begin", {}]);
  });

  it("importCommit sends job_id", async () => {
    const { client, calls } = recordingClient();
    await client.importCommit("20261003T140000Z-0000aaaa");
    expect(calls[0]).toEqual(["import_commit", { job_id: "20261003T140000Z-0000aaaa" }]);
  });

  it("exportBegin sends no arguments beyond vault", async () => {
    const { client, calls } = recordingClient();
    await client.exportBegin();
    expect(calls[0]).toEqual(["export_begin", {}]);
  });

  it("getJobStatus sends job_id", async () => {
    const { client, calls } = recordingClient();
    await client.getJobStatus("20261003T140000Z-0000aaaa");
    expect(calls[0]).toEqual(["get_job_status", { job_id: "20261003T140000Z-0000aaaa" }]);
  });

  it("listJobs sends limit only when given", async () => {
    const { client, calls } = recordingClient();
    await client.listJobs();
    expect(calls[0]).toEqual(["list_jobs", {}]);
    await client.listJobs(5);
    expect(calls[1]).toEqual(["list_jobs", { limit: 5 }]);
  });

  it("all five methods spread the current vault argument", async () => {
    const { client, calls } = recordingClient();
    client.setVault("v-2");
    await client.importBegin("a.zip");
    await client.importCommit("job-1");
    await client.exportBegin();
    await client.getJobStatus("job-1");
    await client.listJobs();
    for (const [, args] of calls) {
      expect(args).toMatchObject({ vault: "v-2" });
    }
  });

  it("maps a JOB_NOT_FOUND isError result to VaultToolError", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        200,
        rpcSuccess(1, {
          content: [{ type: "text", text: "JOB_NOT_FOUND: job not found: x" }],
          isError: true,
          structuredContent: { code: "JOB_NOT_FOUND", message: "job not found: x", jobId: "x" },
        }),
      ),
    ) as unknown as typeof fetch;
    const client = clientWithFetch(fetchImpl);
    const err = await client.getJobStatus("x").catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).code).toBe("JOB_NOT_FOUND");
  });
});

describe("VaultClient attachment methods", () => {
  function recordingClient(): { client: VaultClient; calls: Array<[string, Record<string, unknown>]> } {
    const calls: Array<[string, Record<string, unknown>]> = [];
    const client = new VaultClient(async (name, args) => {
      calls.push([name, args]);
      return { structuredContent: { ok: true } };
    });
    return { client, calls };
  }

  it("listAttachments sends only the given filters", async () => {
    const { client, calls } = recordingClient();
    await client.listAttachments();
    expect(calls[0]).toEqual(["list_attachments", {}]);
    await client.listAttachments({ folder: "Trips", recursive: false, limit: 10, cursor: "c1" });
    expect(calls[1]).toEqual(["list_attachments", { folder: "Trips", recursive: false, limit: 10, cursor: "c1" }]);
  });

  it("getAttachmentUrl sends path and from, omitting from when absent", async () => {
    const { client, calls } = recordingClient();
    await client.getAttachmentUrl("photo.png", "Trips/Rome.md");
    expect(calls[0]).toEqual(["get_attachment_url", { path: "photo.png", from: "Trips/Rome.md" }]);
    await client.getAttachmentUrl("photo.png");
    expect(calls[1]).toEqual(["get_attachment_url", { path: "photo.png" }]);
  });

  it("readAttachment sends path and from, omitting from when absent", async () => {
    const { client, calls } = recordingClient();
    await client.readAttachment("photo.png", "Trips/Rome.md");
    expect(calls[0]).toEqual(["read_attachment", { path: "photo.png", from: "Trips/Rome.md" }]);
    await client.readAttachment("photo.png");
    expect(calls[1]).toEqual(["read_attachment", { path: "photo.png" }]);
  });

  it("beginAttachmentUpload sends path, size and content_type, omitting content_type when absent", async () => {
    const { client, calls } = recordingClient();
    await client.beginAttachmentUpload("big.bin", 1000, "application/octet-stream");
    expect(calls[0]).toEqual(["begin_attachment_upload", { path: "big.bin", size: 1000, content_type: "application/octet-stream" }]);
    await client.beginAttachmentUpload("big.bin", 1000);
    expect(calls[1]).toEqual(["begin_attachment_upload", { path: "big.bin", size: 1000 }]);
  });

  it("writeAttachment sends path, base64 and content_type, omitting content_type when absent", async () => {
    const { client, calls } = recordingClient();
    await client.writeAttachment("doc.txt", "aGVsbG8=", "text/plain");
    expect(calls[0]).toEqual(["write_attachment", { path: "doc.txt", base64: "aGVsbG8=", content_type: "text/plain" }]);
    await client.writeAttachment("doc.txt", "aGVsbG8=");
    expect(calls[1]).toEqual(["write_attachment", { path: "doc.txt", base64: "aGVsbG8=" }]);
  });

  it("deleteAttachment sends path", async () => {
    const { client, calls } = recordingClient();
    await client.deleteAttachment("doc.txt");
    expect(calls[0]).toEqual(["delete_attachment", { path: "doc.txt" }]);
  });

  it("all six methods spread the current vault argument", async () => {
    const { client, calls } = recordingClient();
    client.setVault("v-2");
    await client.listAttachments();
    await client.getAttachmentUrl("a.png");
    await client.readAttachment("a.png");
    await client.beginAttachmentUpload("a.png", 10);
    await client.writeAttachment("a.png", "aGVsbG8=");
    await client.deleteAttachment("a.png");
    for (const [, args] of calls) {
      expect(args).toMatchObject({ vault: "v-2" });
    }
  });

  it("maps a PLAN_REQUIRED isError result to VaultToolError", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        200,
        rpcSuccess(1, {
          content: [{ type: "text", text: "PLAN_REQUIRED: attachments need a plan with storage" }],
          isError: true,
          structuredContent: { code: "PLAN_REQUIRED", message: "attachments need a plan with storage", feature: "attachments", plan: "free", requiredPlan: "personal" },
        }),
      ),
    ) as unknown as typeof fetch;
    const client = clientWithFetch(fetchImpl);
    const err = await client.writeAttachment("a.png", "aGVsbG8=").catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).code).toBe("PLAN_REQUIRED");
  });

  it("maps a TOO_LARGE isError result to VaultToolError", async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse(
        200,
        rpcSuccess(1, {
          content: [{ type: "text", text: "TOO_LARGE: attachment is too big" }],
          isError: true,
          structuredContent: { code: "TOO_LARGE", message: "attachment is too big", size: 6_000_000, maxBytes: 5_000_000 },
        }),
      ),
    ) as unknown as typeof fetch;
    const client = clientWithFetch(fetchImpl);
    const err = await client.readAttachment("big.bin").catch((e) => e);
    expect(err).toBeInstanceOf(VaultToolError);
    expect((err as VaultToolError).code).toBe("TOO_LARGE");
  });
});
