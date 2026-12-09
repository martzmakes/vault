// In-process test harness for the web app's Playwright suites:
// builds the static app (scripts/build-web.ts) into a temp dir, serves it
// plus a fake `/oauth/token` and a real MCP server at `/mcp` (same
// `createMcpHandler` wiring as src/mcp/handler.ts's `getMcpHandlerForTenant`) from one
// `node:http` server, and re-indexes after every write/delete/move so
// backlinks/search reflect what the page just did.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type MiniSearch from "minisearch";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { Browser } from "playwright";
import { buildWeb } from "../../scripts/build-web.js";
import { buildServer } from "../../src/mcp/server.js";
import { resetEntitlementsCache } from "../../src/mcp/tools.js";
import { resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { indexNote, removeNote, type IndexerDeps, type IndexerIndexStore, type IndexScope } from "../../src/indexer/handler.js";
import { runJob, type JobsDeps } from "../../src/jobs/handler.js";
import type { Deps, IndexStoreLike, JobsQueueLike, VaultObjectKind, VaultStoreLike, VectorStoreLike } from "../../src/mcp/deps.js";
import type { VectorItem } from "../../src/aws/vectors.js";
import type { LexicalNoteInput } from "../../src/core/lexical.js";
import type { Graph, JobMessage, Sidecar, TasksIndex } from "../../src/core/types.js";
import { contentTypeFor } from "../../src/jobs/content-types.js";
import { FakeClientRegistry, FakeTenantStore, FakeVaultStore, sampleVaultSeed, type FakeVectorMatch } from "../mcp/fakes.js";
import type { ConnectedClient } from "../../src/mcp/deps.js";

/** A real, minimal 1x1 PNG (not just a few arbitrary bytes), so the web
 * harness's seeded "Files/map.png" (below) and anything a Playwright test
 * uploads through `page.setInputFiles` decode as an actual image — the file
 * view's `<img data-testid="file-preview">` needs bytes a browser will
 * actually render, not just any buffer with the right content type. */
const PNG_1X1_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

/** Exported so a Playwright test that uploads a file (e.g. through the tree
 * header's "Upload file…" button) can reuse the exact same bytes the
 * harness's own seeded "Files/map.png" attachment uses, rather than
 * duplicating the base64 string. */
export function harnessPngBuffer(): Buffer {
  return Buffer.from(PNG_1X1_BASE64, "base64");
}

const PW_BROWSERS = "/opt/pw-browsers";
/** Exported so a Playwright test can set this tenant's plan directly
 * (`harness.deps.tenants.setTenant(TENANT_ID, { plan: "free", unmetered: false })`)
 * — e.g. to exercise QUOTA_EXCEEDED on the import dialog's "New vault…" path. */
export const TENANT_ID = "matt";
const SUBJECT = "owner@example.com";
/** The harness is single-vault: every seeded note lives here, and it's the tenant's default vault. */
const VAULT_ID = "vault-1";
const VAULT_SCOPE: IndexScope = { tenantId: TENANT_ID, vaultId: VAULT_ID };

/** The clients seeded for SUBJECT: Vault's own web app (first-party, localhost) and one DCR client. */
export const HARNESS_CLIENTS: ConnectedClient[] = [
  {
    clientId: "https://localhost/app/oauth-client.json",
    name: "localhost/app/oauth-client.json",
    scope: "mcp:read mcp:tools",
    sessions: 1,
    firstSeen: "2026-10-01T00:00:00.000Z",
    lastSeen: "2026-10-02T00:00:00.000Z",
  },
  {
    clientId: "dcr-claude",
    name: "Claude",
    scope: "mcp:read mcp:tools",
    sessions: 2,
    firstSeen: "2026-09-30T00:00:00.000Z",
    lastSeen: "2026-10-01T00:00:00.000Z",
  },
];

/**
 * Copied from test/app/viewer.e2e.test.ts so every Playwright test shares
 * the same "skip, don't fail, when no Chromium is available" behaviour.
 */
export async function launchBrowser(): Promise<{ browser: Browser | null; reason: string }> {
  if (existsSync(PW_BROWSERS)) process.env.PLAYWRIGHT_BROWSERS_PATH = PW_BROWSERS;
  const { chromium } = await import("playwright");
  const errors: string[] = [];
  for (const opts of [{}, { channel: "chrome" }]) {
    try {
      return { browser: await chromium.launch({ headless: true, ...opts }), reason: "" };
    } catch (err) {
      errors.push(`${JSON.stringify(opts)}: ${String(err).split("\n")[0]}`);
    }
  }
  return { browser: null, reason: `no Chromium available (${errors.join("; ")})` };
}

// ---------------------------------------------------------------------------
// Shared fake stores
//
// test/mcp/fakes.ts's FakeIndexStore/FakeVectorStore are built for the MCP
// *read* side (IndexStoreLike/VectorStoreLike) and keep their graph/lexical
// state private, with no mutation methods — they can't also serve as the
// indexer's IndexerIndexStore (which needs saveGraph/saveLexical/putSidecar/
// withRetry etc.) or the indexer's vectors (which needs put/delete, not just
// query). Rather than change that shared test helper (used by every MCP
// test), this file defines the smallest shim that satisfies BOTH interfaces
// itself, so one instance really is shared between the MCP server's deps
// and the indexer's deps, as the brief asks. FakeVaultStore already
// satisfies both `VaultStoreLike` (MCP deps) and `Pick<VaultStore, "read" |
// "exists">` (IndexerDeps) as-is, so it needs no shim and is reused directly.
// ---------------------------------------------------------------------------

class SharedIndexStore implements IndexStoreLike, IndexerIndexStore {
  private graph: Graph = { version: 1, notes: {} };
  private graphEtag: string | null = null;
  private lexical: MiniSearch<LexicalNoteInput> | null = null;
  private lexicalEtag: string | null = null;
  private tasks: TasksIndex | null = null;
  private tasksEtag: string | null = null;
  private readonly sidecars = new Map<string, Sidecar>();
  private counter = 0;

  async getSidecar(path: string): Promise<Sidecar | null> {
    return this.sidecars.get(path) ?? null;
  }

  async putSidecar(sidecar: Sidecar): Promise<void> {
    this.sidecars.set(sidecar.path, sidecar);
  }

  async deleteSidecar(path: string): Promise<void> {
    this.sidecars.delete(path);
  }

  async loadGraph(): Promise<{ graph: Graph; etag: string | null }> {
    // Round-trip through JSON like a real S3 load: callers mutate their own
    // draft, never this instance's live reference.
    return { graph: JSON.parse(JSON.stringify(this.graph)) as Graph, etag: this.graphEtag };
  }

  async saveGraph(graph: Graph): Promise<string> {
    this.graph = graph;
    this.graphEtag = `graph-${++this.counter}`;
    return this.graphEtag;
  }

  async loadLexical(): Promise<{ index: MiniSearch<LexicalNoteInput> | null; etag: string | null }> {
    return { index: this.lexical, etag: this.lexicalEtag };
  }

  async saveLexical(index: MiniSearch<LexicalNoteInput>): Promise<string> {
    this.lexical = index;
    this.lexicalEtag = `lexical-${++this.counter}`;
    return this.lexicalEtag;
  }

  async headGraphEtag(): Promise<string | null> {
    return this.graphEtag;
  }

  async loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }> {
    return { index: this.tasks, etag: this.tasksEtag };
  }

  async saveTasks(index: TasksIndex): Promise<string> {
    this.tasks = index;
    this.tasksEtag = `tasks-${++this.counter}`;
    return this.tasksEtag;
  }

  async headTasksEtag(): Promise<string | null> {
    return this.tasksEtag;
  }

  async withRetry<T>(fn: (attempt: number) => Promise<T>): Promise<T> {
    return fn(1);
  }
}

class SharedVectorStore implements VectorStoreLike {
  private readonly items = new Map<string, VectorItem>();

  constructor(private readonly seedMatches: FakeVectorMatch[]) {}

  async put(items: VectorItem[]): Promise<void> {
    for (const item of items) this.items.set(item.id, item);
  }

  async delete(ids: string[]): Promise<void> {
    for (const id of ids) this.items.delete(id);
  }

  async query(
    _vector: number[],
    topK: number,
  ): Promise<Array<{ id: string; score: number; metadata: { path: string; headingPath: string; tags: string[]; excerpt: string } }>> {
    if (this.seedMatches.length > 0) return this.seedMatches.slice(0, topK);
    return Array.from(this.items.values())
      .slice(0, topK)
      .map((item) => ({ id: item.id, score: 0.5, metadata: item.metadata }));
  }
}

/**
 * Replaces FakeJobsQueue for the web harness: `enqueue` runs the real
 * jobs Lambda handler (`runJob`, src/jobs/handler.ts) against the same fake
 * stores the MCP server's tools used, so the Playwright import/export flow
 * actually unpacks/packs a zip instead of leaving the job `queued` forever.
 * Resolving (vs. rejecting) `enqueue` even on failure mirrors SQS/Lambda: the
 * caller (import_commit/export_begin) only enqueues a message, it never
 * learns the job's outcome directly — `runJob` itself already marks the row
 * `failed` with the error, same as the real handler.
 */
class FakeJobsRunner implements JobsQueueLike {
  constructor(
    private readonly deps: Omit<JobsDeps, "log">,
    private readonly delayMs?: number,
  ) {}

  async enqueue(message: JobMessage): Promise<void> {
    const run = async (): Promise<void> => {
      try {
        await runJob(message, this.deps);
      } catch (err) {
        console.error(`FakeJobsRunner: job ${message.jobId} (${message.type}) failed`, err);
      }
    };
    if (this.delayMs === undefined) {
      await run();
      return;
    }
    setTimeout(() => void run(), this.delayMs);
  }
}

/**
 * Minimal multipart/form-data parser for the fake presigned-POST endpoint
 * (attachments' `begin_attachment_upload`): finds the boundary from the
 * request's Content-Type header, splits the body on it, and returns the
 * bytes of the part whose Content-Disposition names `fieldName` (headers
 * and the trailing CRLF stripped) — or `null` if the boundary is missing or
 * no such part is found. Real browsers (FormData + XHR) always send the
 * file field last, per app/web/jobs.ts's uploadWithProgress, but this
 * doesn't assume that order.
 */
function extractMultipartField(contentType: string, body: Buffer, fieldName: string): Buffer | null {
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = match ? (match[1] ?? match[2]).trim() : null;
  if (!boundary) return null;

  const delimiter = Buffer.from(`--${boundary}`);
  const needle = `name="${fieldName}"`;
  let start = body.indexOf(delimiter);
  while (start !== -1) {
    const next = body.indexOf(delimiter, start + delimiter.length);
    if (next === -1) break;
    let partStart = start + delimiter.length;
    if (body[partStart] === 0x0d && body[partStart + 1] === 0x0a) partStart += 2;
    let partEnd = next;
    if (body[partEnd - 2] === 0x0d && body[partEnd - 1] === 0x0a) partEnd -= 2;
    const part = body.subarray(partStart, partEnd);

    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd !== -1) {
      const headers = part.subarray(0, headerEnd).toString("utf8");
      if (headers.includes(needle)) return part.subarray(headerEnd + 4);
    }
    start = next;
  }
  return null;
}

/** Collects a Readable fully into a Buffer (for the fake upload endpoint's
 * GET side, serving a presigned "download"). */
function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
};

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function send(res: ServerResponse, status: number, headers: Record<string, string>, body: string | Buffer): void {
  res.writeHead(status, headers);
  res.end(body);
}

export interface ToolCallRecord {
  name: string;
  args: unknown;
}

export interface WebHarnessOptions {
  /** Seeded vault content (path -> markdown). Defaults to sample-vault/. */
  seed?: Record<string, string>;
  /** Seeded `semantic_search`/`get_related_notes` vector matches. */
  vectorMatches?: FakeVectorMatch[];
  /** HTTP status `/oauth/token` answers with (default 200). */
  tokenStatus?: number;
  /** Artificially delays a `read_note` call for the given path by this many
   * milliseconds before dispatching it to the real MCP handler — lets a test
   * deterministically reproduce "an older navigation's fetch resolves after a
   * newer one's" races (app/web/views/browse.ts's tree highlight, app/web/
   * views/edit.ts's leave guard) instead of hoping for one. */
  readNoteDelayMs?: Record<string, number>;
  /** Makes the fake client registry throw on every call, so a test can
   * exercise the account view's `[data-testid="clients-error"]` card
   * without touching the usage card's own independent load. */
  clientsFail?: boolean;
  /** Extra vaults on the tenant (id -> name and seeded notes), each with its
   * OWN stores, unlike the default vault-1: lets a test switch vaults and see
   * different content (e.g. a same-named folder holding different notes). */
  extraVaults?: Record<string, { name: string; seed: Record<string, string> }>;
  /** Makes every `list_vaults` call come back as a tool error (the switcher's
   * failure path), without touching any other tool. */
  listVaultsFails?: boolean;
  /** Runs each enqueued import/export job this many milliseconds AFTER
   * import_commit/export_begin returns (like the real queue + jobs Lambda)
   * instead of synchronously inside the call, so the web app's queued ->
   * done polling path is what a test exercises. */
  jobDelayMs?: number;
  /** Seeds "Files/map.png" (a real 1x1 PNG — see harnessPngBuffer) into the
   * default vault so the tree, the file route and a `![[map.png]]` embed
   * have a real image to resolve (attachments), without every test
   * re-seeding it itself. Default true; set false for a test that asserts
   * the vault root is truly empty (e.g. the "No notes yet" tree state). */
  seedMapPng?: boolean;
}

export interface WebHarnessDeps {
  vault: FakeVaultStore;
  index: SharedIndexStore;
  vectors: SharedVectorStore;
  clients: FakeClientRegistry;
  tenants: FakeTenantStore;
}

export interface WebHarness {
  baseUrl: string;
  deps: WebHarnessDeps;
  /** Every `tools/call` request the fake `/mcp` endpoint received, plus every
   * `/oauth/token` request (recorded as `{ name: "oauth/token", args: <form
   * fields> }`), in request order. */
  calls: ToolCallRecord[];
  close(): Promise<void>;
}

/** Best-effort JSON-RPC body parse: the modern per-request path answers as
 * plain JSON, but tolerate an SSE `data:` frame too (see test/mcp/handler.test.ts
 * parseJsonRpcBody) in case a header this harness forwards ever triggers it. */
function parseJsonRpcResponseBody(contentType: string, text: string): unknown {
  if (contentType.includes("event-stream")) {
    const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
    try {
      return JSON.parse(dataLine ? dataLine.slice("data:".length).trim() : "{}");
    } catch {
      return undefined;
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export async function startWebHarness(opts: WebHarnessOptions = {}): Promise<WebHarness> {
  const seed = opts.seed ?? sampleVaultSeed();
  const outDir = mkdtempSync(path.join(tmpdir(), "vault-web-"));
  await buildWeb({ outDir, host: "localhost" });

  // The MCP handler below runs in this same process, and list_clients'/
  // get_usage's firstParty flag (src/mcp/tools.ts isFirstParty/
  // firstPartyClientId) reads process.env.PUBLIC_HOST directly — it isn't
  // threaded through Deps. Matching it to the "localhost" host the app was
  // just built for is what makes HARNESS_CLIENTS' first entry (clientId
  // "https://localhost/app/oauth-client.json") come back firstParty: true.
  // Restored in close() so it never leaks into a test file that runs later
  // in the same worker.
  const previousPublicHost = process.env.PUBLIC_HOST;
  process.env.PUBLIC_HOST = "localhost";

  const vault = new FakeVaultStore(seed);
  if (opts.seedMapPng ?? true) {
    await vault.putObject("vault", "Files/map.png", harnessPngBuffer(), "image/png");
  }
  const index = new SharedIndexStore();
  const vectors = new SharedVectorStore(opts.vectorMatches ?? []);
  const tenants = new FakeTenantStore();
  tenants.setVault(TENANT_ID, { vaultId: VAULT_ID, name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
  tenants.setTenant(TENANT_ID, { plan: "pro", unmetered: true, defaultVaultId: VAULT_ID });
  const clients = new FakeClientRegistry();
  clients.set(SUBJECT, HARNESS_CLIENTS);
  // Unlike FakeClientRegistry's own `failNext` (consumed once, for metering's
  // fail-open tests), the account view's "clients card failed, usage card
  // didn't" test needs every list_clients call to fail — so this overrides
  // the instance method directly rather than extending the shared fake.
  if (opts.clientsFail) {
    clients.listClients = async () => {
      throw new Error("client registry is unavailable");
    };
  }
  const embed = async (texts: string[]): Promise<number[][]> => texts.map((t) => [t.length, t.length % 7, 1]);

  const extraStores = new Map<string, { vault: FakeVaultStore; index: SharedIndexStore; vectors: SharedVectorStore }>();
  for (const [vaultId, extra] of Object.entries(opts.extraVaults ?? {})) {
    tenants.setVault(TENANT_ID, { vaultId, name: extra.name, createdAt: "2026-01-02T00:00:00.000Z", updatedAt: "2026-01-02T00:00:00.000Z" });
    extraStores.set(vaultId, { vault: new FakeVaultStore(extra.seed), index: new SharedIndexStore(), vectors: new SharedVectorStore([]) });
  }

  // Mirrors mcpDeps.stores below: whichever FakeVaultStore a tool call's
  // vault id would resolve to is also where the jobs handler must read/write
  // (the uploaded zip, the unpacked notes, the packed export) — otherwise an
  // import_commit's enqueue would run against the wrong store and "upload
  // not found".
  const vaultForJob = (_tenantId: string, vaultId: string): VaultStoreLike => extraStores.get(vaultId)?.vault ?? vault;

  const mcpDeps: Deps = {
    // vault-1 (and any id not in extraVaults, e.g. one created by a test)
    // resolves to the shared, indexed stores; each extra vault has its own.
    stores: (vaultId) => extraStores.get(vaultId) ?? { vault, index, vectors },
    tenants,
    clients,
    embed,
    jobs: new FakeJobsRunner({ tenants, vaultFor: vaultForJob, tmpDir: tmpdir() }, opts.jobDelayMs),
  };
  const indexerDeps: IndexerDeps = {
    vault,
    index,
    vectors,
    embed,
    publish: async () => {},
  };

  resetVaultViewCache();
  // src/mcp/tools.ts caches the tenant record and vault list process-wide,
  // keyed only by tenantId — and every harness instance in this suite
  // shares the same TENANT_ID. Without this, a vault created by an earlier
  // test (e.g. the vault-switcher Playwright test) stays cached and leaks
  // into a later test's brand-new FakeTenantStore for up to 30s.
  resetEntitlementsCache();
  for (const notePath of Object.keys(seed)) {
    await indexNote(VAULT_SCOPE, notePath, indexerDeps);
  }

  const mcpHandler = createMcpHandler(
    () => buildServer({ tenantId: TENANT_ID, subject: SUBJECT, scopes: [], clientId: null }, mcpDeps),
    { legacy: "stateless", responseMode: "json" },
  );

  const calls: ToolCallRecord[] = [];

  async function maybeReindex(parsedRequest: unknown, parsedResponse: unknown): Promise<void> {
    const req = parsedRequest as { method?: string; params?: { name?: string; arguments?: Record<string, unknown> } } | undefined;
    if (!req || req.method !== "tools/call" || !req.params?.name) return;

    const res = parsedResponse as { result?: { isError?: boolean } } | undefined;
    if (res?.result?.isError) return; // the tool call itself failed — nothing changed to reindex

    const { name, arguments: args = {} } = req.params;
    let touched = false;
    if (name === "write_note" && typeof args.path === "string") {
      await indexNote(VAULT_SCOPE, args.path, indexerDeps);
      touched = true;
    } else if (name === "delete_note" && typeof args.path === "string") {
      await removeNote(VAULT_SCOPE, args.path, indexerDeps);
      touched = true;
    } else if (name === "move_note" && typeof args.from === "string" && typeof args.to === "string") {
      await removeNote(VAULT_SCOPE, args.from, indexerDeps);
      await indexNote(VAULT_SCOPE, args.to, indexerDeps);
      touched = true;
    } else if (name === "complete_task" && typeof args.path === "string") {
      await indexNote(VAULT_SCOPE, args.path, indexerDeps);
      touched = true;
    }
    if (touched) resetVaultViewCache();
  }

  async function handleToken(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readBody(req);
    const params = new URLSearchParams(body.toString("utf8"));
    calls.push({ name: "oauth/token", args: Object.fromEntries(params.entries()) });

    const status = opts.tokenStatus ?? 200;
    if (status !== 200) {
      send(res, status, { "content-type": "application/json" }, JSON.stringify({ error: "invalid_grant" }));
      return;
    }
    const grantType = params.get("grant_type");
    if (grantType === "authorization_code" && (!params.get("code") || !params.get("code_verifier"))) {
      send(res, 400, { "content-type": "application/json" }, JSON.stringify({ error: "invalid_grant" }));
      return;
    }

    send(
      res,
      200,
      { "content-type": "application/json" },
      JSON.stringify({
        access_token: "test-token",
        refresh_token: "test-refresh-2",
        token_type: "Bearer",
        expires_in: 3600,
      }),
    );
  }

  async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.authorization !== "Bearer test-token") {
      send(
        res,
        401,
        { "content-type": "application/json", "www-authenticate": 'Bearer realm="vault"' },
        JSON.stringify({ error: "unauthorized" }),
      );
      return;
    }

    const bodyBuf = await readBody(req);
    let parsedRequest: unknown;
    try {
      parsedRequest = JSON.parse(bodyBuf.toString("utf8"));
    } catch {
      parsedRequest = undefined;
    }
    const reqObj = parsedRequest as { method?: string; params?: { name?: string; arguments?: unknown } } | undefined;
    if (reqObj?.method === "tools/call" && reqObj.params?.name) {
      calls.push({ name: reqObj.params.name, args: reqObj.params.arguments ?? {} });
    }

    if (opts.listVaultsFails && reqObj?.method === "tools/call" && reqObj.params?.name === "list_vaults") {
      const id = (parsedRequest as { id?: unknown }).id ?? null;
      send(
        res,
        200,
        { "content-type": "application/json" },
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "UPSTREAM_ERROR: registry unavailable" }],
            structuredContent: { code: "UPSTREAM_ERROR", message: "registry unavailable", service: "dynamodb" },
          },
        }),
      );
      return;
    }

    if (reqObj?.method === "tools/call" && reqObj.params?.name === "read_note") {
      const args = reqObj.params.arguments as { path?: string } | undefined;
      const delayMs = args?.path ? opts.readNoteDelayMs?.[args.path] : undefined;
      if (delayMs) await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === "string") headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(", "));
    }

    const request = new Request(`http://localhost${req.url ?? "/mcp"}`, {
      method: "POST",
      headers,
      body: new Uint8Array(bodyBuf),
    });

    const response = await mcpHandler.fetch(request, {
      authInfo: { token: "test-token", clientId: SUBJECT, scopes: [] },
    });

    const responseBuf = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") ?? "";
    const parsedResponse = parseJsonRpcResponseBody(contentType, responseBuf.toString("utf8"));
    await maybeReindex(parsedRequest, parsedResponse);

    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      outHeaders[key] = value;
    });
    send(res, response.status, outHeaders, responseBuf);
  }

  /**
   * Stands in for S3 behind the presigned URLs FakeVaultStore.presignUpload/
   * presignDownload hand out once `presignBase` is set (below): `PUT
   * /fake-upload/<kind>/<name>` collects the body and writes it through
   * `putObject` (same key format `${kind}/${name}` every other object
   * helper uses) on EVERY known FakeVaultStore — the presigned URL carries
   * no vault id, and an import into a brand-new vault resolves (via
   * `vaultForJob`/`mcpDeps.stores`'s own fallback) to the same shared
   * default `vault` instance that any *other* not-pre-registered vault id
   * would, so writing to every instance guarantees whichever one the job
   * handler later reads from already has it. `GET /fake-upload/<kind>/
   * <name>` is the download side (an export's presigned `downloadUrl`):
   * it serves the first instance that has the object.
   */
  /**
   * `POST /fake-upload/post/<kind>/<name>` stands in for S3's presigned-POST
   * endpoint (attachments' `begin_attachment_upload` -> `presignPost`,
   * test/mcp/fakes.ts): pulls the `file` field out of the multipart body and
   * writes it through `putObject`, same as the PUT route does for an
   * import/export zip, on every known FakeVaultStore (the presigned URL
   * carries no vault id either).
   */
  async function handleFakePost(req: IncomingMessage, res: ServerResponse, kind: VaultObjectKind, name: string): Promise<void> {
    const contentType = req.headers["content-type"] ?? "";
    const body = await readBody(req);
    const file = extractMultipartField(contentType, body, "file");
    if (!file) {
      send(res, 400, { "content-type": "text/plain" }, "no file field in multipart body");
      return;
    }
    const allStores = [vault, ...Array.from(extraStores.values()).map((s) => s.vault)];
    for (const store of allStores) await store.putObject(kind, name, file, contentTypeFor(name));
    send(res, 204, {}, "");
  }

  async function handleFakeUpload(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const rest = pathname.slice("/fake-upload/".length);

    if (rest.startsWith("post/")) {
      const afterPost = rest.slice("post/".length);
      const postSlash = afterPost.indexOf("/");
      if (postSlash === -1) {
        send(res, 400, { "content-type": "text/plain" }, "bad fake-upload post path");
        return;
      }
      await handleFakePost(
        req,
        res,
        afterPost.slice(0, postSlash) as VaultObjectKind,
        decodeURIComponent(afterPost.slice(postSlash + 1)),
      );
      return;
    }

    const slash = rest.indexOf("/");
    if (slash === -1) {
      send(res, 400, { "content-type": "text/plain" }, "bad fake-upload path");
      return;
    }
    const kind = rest.slice(0, slash) as VaultObjectKind;
    const name = decodeURIComponent(rest.slice(slash + 1));
    const allStores = [vault, ...Array.from(extraStores.values()).map((s) => s.vault)];

    if (req.method === "PUT") {
      const body = await readBody(req);
      for (const store of allStores) await store.putObject(kind, name, body, "application/zip");
      send(res, 200, { "content-type": "text/plain" }, "ok");
      return;
    }

    if (req.method === "GET") {
      for (const store of allStores) {
        const got = await store.getObjectStream(kind, name);
        if (got) {
          send(res, 200, { "content-type": got.contentType ?? "application/zip" }, await collectStream(got.body));
          return;
        }
      }
      send(res, 404, { "content-type": "text/plain" }, "not found");
      return;
    }

    send(res, 405, { "content-type": "text/plain" }, "method not allowed");
  }

  function handleStatic(pathname: string, res: ServerResponse): void {
    // A real static file wins outright (assets/*, favicon.svg,
    // oauth-client.json, ...) — only when nothing exists at this exact path
    // does it fall back to the app shell's index.html, same as the
    // CloudFront behaviour this stands in for. A route like
    // "/app/note/Projects/Walnut Coffee Table.md" has a "." in it too, so
    // extension-sniffing can't tell a real file from a client-side route.
    const exactPath = path.join(outDir, pathname);
    const isRealFile = exactPath.startsWith(outDir) && existsSync(exactPath) && statSync(exactPath).isFile();
    const rel = isRealFile ? pathname : pathname.startsWith("/app") ? "/app/index.html" : "/index.html";
    const filePath = path.join(outDir, rel);
    if (!filePath.startsWith(outDir) || !existsSync(filePath)) {
      send(res, 404, { "content-type": "text/plain" }, "not found");
      return;
    }
    const ext = path.extname(filePath);
    const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
    send(res, 200, { "content-type": contentType }, readFileSync(filePath));
  }

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? "/", "http://localhost");
        if ((req.method === "PUT" || req.method === "GET" || req.method === "POST") && url.pathname.startsWith("/fake-upload/")) {
          await handleFakeUpload(req, res, url.pathname);
          return;
        }
        if (req.method === "POST" && url.pathname === "/oauth/token") {
          await handleToken(req, res);
          return;
        }
        if (req.method === "POST" && url.pathname === "/mcp") {
          await handleMcp(req, res);
          return;
        }
        if (req.method === "GET" || req.method === "HEAD") {
          handleStatic(url.pathname, res);
          return;
        }
        send(res, 404, { "content-type": "text/plain" }, "not found");
      } catch (err) {
        send(res, 500, { "content-type": "text/plain" }, String(err));
      }
    })();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Point every FakeVaultStore's presigned import/export URLs at this same
  // server's /fake-upload/ route (see handleFakeUpload above) instead of
  // the default "https://fake-s3.test/..." placeholder, so the Playwright
  // import/export flow really PUTs/GETs a zip.
  for (const store of [vault, ...Array.from(extraStores.values()).map((s) => s.vault)]) {
    store.presignBase = `${baseUrl}/fake-upload`;
  }

  return {
    baseUrl,
    deps: { vault, index, vectors, clients, tenants },
    calls,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      resetVaultViewCache();
      resetEntitlementsCache();
      if (previousPublicHost === undefined) delete process.env.PUBLIC_HOST;
      else process.env.PUBLIC_HOST = previousPublicHost;
      rmSync(outDir, { recursive: true, force: true });
    },
  };
}
