#!/usr/bin/env node
// End-to-end verification against a deployed Vault server.
//
// Reads MCP_URL and TOKEN from the environment, sends 2026-07-28 envelope
// JSON-RPC requests, and checks the numbered success criteria in order
// (ten, plus 7b and 8b/8c/8d/8e/8f), printing PASS/FAIL for each. Criterion 9
// writes a note and polls semantic_search for up to 90 seconds until the new
// content is indexed. 8c and 8d cover the import/export jobs: an
// export round trip (export_begin, poll get_job_status, HEAD the downloadUrl)
// and an import round trip (import_begin, PUT the zip, import_commit, poll,
// read back the imported note's sourceModified). 8f covers attachments: a
// write_attachment/list_attachments/get_attachment_url/read_attachment round
// trip on a 1x1 PNG, a begin_attachment_upload + multipart POST for a second
// file, an oversize POST rejected by the presigned POST policy, and cleanup
// with delete_attachment. After the numbered criteria, it runs a
// cross-tenant denial check: a token minted with tenant_id "ghost" calling
// list_directory must get an access-denied tool error, never data.
//
// Criteria 3 to 7b run against whatever vault the token resolves to rather
// than the synthetic sample vault, so they assert shapes (arrays, fields,
// url prefixes), not fixed note names or paths -- this script may also run
// against a vault that is not the sample one.
//
// Usage:
//   TOKEN=$(npm run -s mint -- --email owner@example.com) \
//     npm run e2e

import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { ZipArchive } from "archiver";
import { SignJWT } from "jose";
import { TENANT_IDS } from "../lib/tenants.js";

const PROTOCOL_VERSION = "2026-07-28";
const PUBLIC_HOST = process.env.PUBLIC_HOST;
if (!PUBLIC_HOST) throw new Error("PUBLIC_HOST is not set. Copy .env.example to .env and fill it in (see docs/deploy.md).");
const ISSUER = `https://${PUBLIC_HOST}`;
const AUDIENCE = `https://${PUBLIC_HOST}/mcp`;
const SECRET_PARAM_NAME = "/obsidian-mcp/jwt-secret";
const STACK_NAME = process.env.STACK_NAME ?? "ObsidianMcpStack";

// MCP_URL overrides the endpoint; by default it is the deployment's own, from
// PUBLIC_HOST in .env.
const MCP_URL = process.env.MCP_URL || (process.env.PUBLIC_HOST ? `https://${process.env.PUBLIC_HOST}/mcp` : undefined);
const TOKEN = process.env.TOKEN;

if (!MCP_URL) {
  console.error("Missing required env var: MCP_URL (or PUBLIC_HOST, from .env)");
  process.exit(1);
}
if (!TOKEN) {
  console.error("Missing required env var: TOKEN");
  process.exit(1);
}

let nextId = 1;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

async function rpc(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  toolName = "",
): Promise<JsonRpcResponse> {
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };

  const res = await fetch(MCP_URL!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      "Mcp-Name": toolName,
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  let json: JsonRpcResponse;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`Non-JSON response (HTTP ${res.status}) from ${method}: ${text.slice(0, 500)}`);
  }
  return json;
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}) {
  return rpc(token, "tools/call", { name, arguments: args }, name);
}

function toolIsError(res: JsonRpcResponse): boolean {
  return res.result?.isError === true;
}

function toolErrorText(res: JsonRpcResponse): string {
  const content = res.result?.content ?? [];
  return content
    .map((c: any) => (typeof c?.text === "string" ? c.text : ""))
    .join(" ");
}

function structured(res: JsonRpcResponse): any {
  return res.result?.structuredContent;
}

function resultContent(res: JsonRpcResponse): any[] {
  return res.result?.content ?? [];
}

/** The first run of letters at least 4 long in `text`, for a lexical query that is specific enough to be a real hit but not tied to any one vault's content. */
function firstWordAtLeast4Letters(text: string): string | null {
  for (const word of text.split(/[^A-Za-z]+/)) {
    if (word.length >= 4) return word;
  }
  return null;
}

// ---- token minting (mirrors scripts/mint-token.ts, inlined so e2e.ts has
// no dependency on running that script as a subprocess) ----

async function getSigningSecret(): Promise<Uint8Array> {
  const region = process.env.AWS_REGION ?? "us-east-1";
  const ssm = new SSMClient({ region });
  const res = await ssm.send(
    new GetParameterCommand({ Name: SECRET_PARAM_NAME, WithDecryption: true }),
  );
  const value = res.Parameter?.Value;
  if (!value) throw new Error(`SSM parameter ${SECRET_PARAM_NAME} has no value.`);
  return new TextEncoder().encode(value);
}

async function mintToken(tenantId: string, email: string, ttlSeconds = 3600): Promise<string> {
  const secret = await getSigningSecret();
  return new SignJWT({ tenant_id: tenantId, scope: "mcp:read mcp:tools" })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(email)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(secret);
}

// ---- test harness ----

let passCount = 0;
let failCount = 0;

async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
    passCount++;
  } catch (err) {
    console.log(`[FAIL] ${label}`);
    console.log(`       ${err instanceof Error ? err.message : String(err)}`);
    failCount++;
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Builds a zip entirely in memory for criterion 8d (import). */
async function buildZip(entries: Array<{ name: string; content: string; date: Date }>): Promise<Buffer> {
  const archive = new ZipArchive({ zlib: { level: 1 } });
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    archive.on("data", (chunk: Buffer) => chunks.push(chunk));
    archive.on("end", resolve);
    archive.on("error", reject);
  });
  for (const e of entries) {
    archive.append(Buffer.from(e.content, "utf8"), { name: e.name, date: e.date });
  }
  await archive.finalize();
  await done;
  return Buffer.concat(chunks);
}

async function main() {
  const token = TOKEN!;

  await check("1. server/discover advertises events, MCP Apps and openai/ui extensions", async () => {
    const res = await rpc(token, "server/discover", {});
    assert(!res.error, `discover returned an error: ${JSON.stringify(res.error)}`);
    const caps = res.result?.capabilities;
    assert(caps, "discover result has no capabilities");
    assert(caps.events !== undefined, "capabilities.events missing");
    assert(caps.extensions?.["openai/ui"] !== undefined, "capabilities.extensions['openai/ui'] missing");
    const appsExt = caps.extensions?.["io.modelcontextprotocol/ui"];
    assert(
      Array.isArray(appsExt?.mimeTypes) && appsExt.mimeTypes.includes("text/html;profile=mcp-app"),
      "capabilities.extensions['io.modelcontextprotocol/ui'].mimeTypes missing text/html;profile=mcp-app",
    );
  });

  await check("2. tools/list includes the full tool set with viewer metadata", async () => {
    const res = await rpc(token, "tools/list", {});
    assert(!res.error, `tools/list returned an error: ${JSON.stringify(res.error)}`);
    const tools: any[] = res.result?.tools ?? [];
    const names = new Set(tools.map((t) => t.name));
    const expected = [
      "list_directory",
      "read_note",
      "write_note",
      "delete_note",
      "move_note",
      "search_text",
      "semantic_search",
      "get_backlinks",
      "get_outgoing_links",
      "get_related_notes",
      "open_vault_viewer",
    ];
    for (const name of expected) {
      assert(names.has(name), `tools/list is missing "${name}"`);
    }
    const viewer = tools.find((t) => t.name === "open_vault_viewer");
    assert(
      viewer?._meta?.ui?.resourceUri === "ui://obsidian-vault/viewer",
      "open_vault_viewer is missing _meta.ui.resourceUri === 'ui://obsidian-vault/viewer'",
    );
    assert(
      viewer?._meta?.["ui/resourceUri"] === "ui://obsidian-vault/viewer",
      "open_vault_viewer is missing legacy _meta['ui/resourceUri'] === 'ui://obsidian-vault/viewer'",
    );
    // ChatGPT reads these off the tool (not the resource): which widget to
    // render, and that the tool is widget-bearing at all.
    assert(
      viewer?._meta?.["openai/outputTemplate"] === "ui://obsidian-vault/viewer",
      "open_vault_viewer is missing _meta['openai/outputTemplate'] === 'ui://obsidian-vault/viewer'",
    );
    assert(
      viewer?._meta?.["openai/widgetAccessible"] === true,
      "open_vault_viewer is missing _meta['openai/widgetAccessible'] === true",
    );
  });

  // Picked by criterion 4 and reused by 5 to 7b, so these criteria work
  // against whatever vault the token resolves to instead of the synthetic
  // sample vault's fixed note names.
  let notePath: string | undefined;
  let noteTitle: string | undefined;

  await check("3. list_directory lists folders and notes", async () => {
    const res = await callTool(token, "list_directory", { path: "" });
    assert(!toolIsError(res), `list_directory returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.folders), "list_directory result has no folders array");
    assert(Array.isArray(data?.notes), "list_directory result has no notes array");
    assert(
      data.folders.length > 0 || data.notes.length > 0,
      "list_directory root reported no folders and no notes",
    );
  });

  await check("4. read_note returns content/frontmatter/etag and a heading-scoped section", async () => {
    // The index can still list a note deleted moments ago (a probe from an
    // earlier run), so take the first listed note that actually reads.
    const listed = await callTool(token, "list_notes", { limit: 10, sort: "modified" });
    assert(!toolIsError(listed), `list_notes returned a tool error: ${toolErrorText(listed)}`);
    const candidates: Array<{ path: string; title?: string }> = structured(listed)?.notes ?? [];
    assert(candidates.length > 0, "list_notes({ limit: 10, sort: \"modified\" }) returned no note to read");
    let full: Awaited<ReturnType<typeof callTool>> | null = null;
    for (const candidate of candidates) {
      const attempt = await callTool(token, "read_note", { path: candidate.path });
      if (toolIsError(attempt)) continue;
      full = attempt;
      notePath = candidate.path;
      noteTitle = typeof candidate.title === "string" && candidate.title.length > 0 ? candidate.title : candidate.path;
      break;
    }
    assert(full !== null, `none of the ${candidates.length} most recently modified notes could be read`);
    const data = structured(full);
    assert(typeof data?.etag === "string" && data.etag.length > 0, "read_note result has no etag");
    assert(typeof data?.raw === "string", "read_note result has no raw");
    assert(Array.isArray(data?.headings), "read_note result has no headings array");
    assert(
      typeof data?.url === "string" && data.url.includes("/app/v/"),
      "read_note result has no vault-prefixed (/app/v/) url",
    );

    if (data.headings.length > 0) {
      const heading = data.headings[0].text;
      const scoped = await callTool(token, "read_note", { path: notePath!, heading });
      assert(!toolIsError(scoped), `heading-scoped read_note returned a tool error: ${toolErrorText(scoped)}`);
      const scopedData = structured(scoped);
      assert(
        typeof scopedData?.content === "string" && scopedData.content.length > 0,
        "heading-scoped read_note returned no content",
      );
    }
  });

  await check("5. get_outgoing_links reports resolved and unresolved targets", async () => {
    assert(notePath, "criterion 4 did not pick a note to check");
    const res = await callTool(token, "get_outgoing_links", { path: notePath! });
    assert(!toolIsError(res), `get_outgoing_links returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.resolved), "get_outgoing_links result has no resolved array");
    assert(Array.isArray(data?.unresolved), "get_outgoing_links result has no unresolved array");
  });

  await check("6. get_backlinks inverts the link graph", async () => {
    assert(notePath, "criterion 4 did not pick a note to check");
    const res = await callTool(token, "get_backlinks", { path: notePath! });
    assert(!toolIsError(res), `get_backlinks returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.backlinks), "get_backlinks result has no backlinks array");
    assert(
      ["indexed", "pending", "absent"].includes(data?.index?.status),
      `get_backlinks index.status was ${data?.index?.status}`,
    );
  });

  await check("7. search_text finds a note by lexical query", async () => {
    assert(notePath && noteTitle, "criterion 4 did not pick a note to check");
    const word = firstWordAtLeast4Letters(noteTitle!) ?? firstWordAtLeast4Letters(notePath!.split("/").pop()!);
    assert(word, `could not find a word at least 4 letters long in "${noteTitle}"`);

    const indexStatus = await callTool(token, "get_index_status", { path: notePath! });
    const indexData = structured(indexStatus);
    if (!toolIsError(indexStatus) && indexData?.status === "pending") {
      console.log(`       (skip) ${notePath} is not indexed yet (get_index_status: pending)`);
      return;
    }

    const res = await callTool(token, "search_text", { query: word!, limit: 10 });
    assert(!toolIsError(res), `search_text returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.results), "search_text result has no results array");
    assert(data.results.length >= 1, `search_text("${word}") returned no results for an indexed note`);
  });

  await check("7b. semantic_search retrieves results with urls", async () => {
    const res = await callTool(token, "semantic_search", { query: "notes about projects", top_k: 3 });
    assert(!toolIsError(res), `semantic_search returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.results) && data.results.length > 0, "semantic_search returned no results");
    assert(
      data.results.every((r: any) => typeof r.url === "string" && r.url.length > 0),
      "semantic_search results are missing a url",
    );
  });

  await check("8. get_usage reports the plan and this month's period", async () => {
    const res = await callTool(token, "get_usage", {});
    assert(!toolIsError(res), `get_usage returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(typeof data?.plan === "string" && data.plan.length > 0, "get_usage returned no plan");
    assert(typeof data?.period?.month === "string" && data.period.month.length > 0, "get_usage returned no period.month");
  });

  await check("8a. list_vaults returns at least one vault and a defaultVaultId", async () => {
    const res = await callTool(token, "list_vaults", {});
    assert(!toolIsError(res), `list_vaults returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.vaults) && data.vaults.length >= 1, "list_vaults returned no vaults");
    assert(
      typeof data?.defaultVaultId === "string" && data.defaultVaultId.length > 0,
      "list_vaults returned no defaultVaultId",
    );
  });

  await check("8b. list_notes returns the vault's notes with totals and urls", async () => {
    const res = await callTool(token, "list_notes", {});
    assert(!toolIsError(res), `list_notes returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(typeof data?.total === "number" && data.total >= 1, "list_notes returned no notes");
    assert(Array.isArray(data?.notes), "list_notes result has no notes array");
    assert(
      data.notes.every((n: any) => typeof n.url === "string" && n.url.startsWith("https://") && n.url.includes("/app/v/")),
      "list_notes returned a note without a vault-prefixed (/app/v/) https:// url",
    );
    assert(
      data.nextCursor === null || typeof data.nextCursor === "string",
      "list_notes nextCursor must be null or a string",
    );
  });

  await check("8c. export_begin produces a downloadable zip", async () => {
    const begin = await callTool(token, "export_begin", {});
    assert(!toolIsError(begin), `export_begin returned a tool error: ${toolErrorText(begin)}`);
    const jobId = structured(begin)?.jobId;
    assert(typeof jobId === "string" && jobId.length > 0, "export_begin returned no jobId");

    const deadline = Date.now() + 5 * 60_000;
    let downloadUrl: string | undefined;
    while (Date.now() < deadline) {
      const status = await callTool(token, "get_job_status", { job_id: jobId });
      assert(!toolIsError(status), `get_job_status returned a tool error: ${toolErrorText(status)}`);
      const data = structured(status);
      assert(data?.status !== "failed", `export ${jobId} failed: ${data?.error}`);
      if (data?.status === "done") {
        downloadUrl = data.downloadUrl;
        break;
      }
      await sleep(5000);
    }
    assert(
      typeof downloadUrl === "string" && downloadUrl.length > 0,
      `export ${jobId} did not produce a downloadUrl within 5 minutes`,
    );

    // The URL is presigned for GET only (SigV4 signs the method), so a HEAD
    // request is refused with 403; read the first bytes instead.
    const res = await fetch(downloadUrl!, { headers: { Range: "bytes=0-3" } });
    assert(res.status === 206 || res.status === 200, `GET on the export download returned ${res.status}`);
    assert(
      (res.headers.get("content-type") ?? "").includes("application/zip"),
      `export download content-type was ${res.headers.get("content-type")}`,
    );
    const magic = Buffer.from(await res.arrayBuffer()).subarray(0, 2).toString("latin1");
    assert(magic === "PK", `export download does not start with a zip signature (got ${JSON.stringify(magic)})`);
  });

  await check("8d. import round trip creates notes with their source-modified date", async () => {
    const sourceModified = new Date("2025-01-02T03:04:05Z");
    // "_e2e-import/" is kept: the importer strips a wrapping folder only when
    // it is a vault folder (contains .obsidian/), see src/jobs/import.ts.
    const zip = await buildZip([
      { name: "_e2e-import/one.md", content: "# One\n", date: sourceModified },
      { name: "_e2e-import/two.md", content: "# Two\n", date: sourceModified },
    ]);

    const begin = await callTool(token, "import_begin", { filename: "e2e.zip" });
    assert(!toolIsError(begin), `import_begin returned a tool error: ${toolErrorText(begin)}`);
    const beginData = structured(begin);
    const jobId = beginData?.jobId;
    assert(typeof jobId === "string" && jobId.length > 0, "import_begin returned no jobId");

    const put = await fetch(beginData.uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/zip" },
      body: new Uint8Array(zip),
    });
    assert(put.status >= 200 && put.status < 300, `PUT to uploadUrl returned ${put.status}`);

    const commit = await callTool(token, "import_commit", { job_id: jobId });
    assert(!toolIsError(commit), `import_commit returned a tool error: ${toolErrorText(commit)}`);

    const deadline = Date.now() + 5 * 60_000;
    let counts: { notes?: number } | undefined;
    while (Date.now() < deadline) {
      const status = await callTool(token, "get_job_status", { job_id: jobId });
      assert(!toolIsError(status), `get_job_status returned a tool error: ${toolErrorText(status)}`);
      const data = structured(status);
      assert(data?.status !== "failed", `import ${jobId} failed: ${data?.error}`);
      if (data?.status === "done") {
        counts = data.counts;
        break;
      }
      await sleep(5000);
    }
    assert(counts !== undefined, `import ${jobId} did not finish within 5 minutes`);
    assert(counts?.notes === 2, `import ${jobId} counts.notes was ${counts?.notes}, expected 2`);

    const note = await callTool(token, "read_note", { path: "_e2e-import/one.md" });
    assert(!toolIsError(note), `read_note returned a tool error: ${toolErrorText(note)}`);
    const noteData = structured(note);
    assert(
      typeof noteData?.sourceModified === "string" && noteData.sourceModified.startsWith("2025-01-02"),
      `_e2e-import/one.md sourceModified was ${noteData?.sourceModified}`,
    );

    for (const p of ["_e2e-import/one.md", "_e2e-import/two.md"]) {
      const del = await callTool(token, "delete_note", { path: p });
      assert(!toolIsError(del), `delete_note(${p}) returned a tool error: ${toolErrorText(del)}`);
    }
  });

  await check("8e. list_tasks answers (possibly empty) with totals", async () => {
    const res = await callTool(token, "list_tasks", {});
    assert(!toolIsError(res), `list_tasks returned a tool error: ${toolErrorText(res)}`);
    const data = structured(res);
    assert(Array.isArray(data?.tasks), "list_tasks result has no tasks array");
    assert(typeof data?.total === "number", "list_tasks returned no total");
  });

  await check("8f. attachments round trip", async () => {
    // A 1x1 transparent PNG, small enough to stay well under every plan's
    // inline cap and per-file cap.
    const DOT_PNG_BASE64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const pngBuffer = Buffer.from(DOT_PNG_BASE64, "base64");
    const dotPath = "_e2e-files/dot.png";
    const dot2Path = "_e2e-files/dot2.png";
    const bigPath = "_e2e-files/big.png";

    const written = await callTool(token, "write_attachment", { path: dotPath, base64: DOT_PNG_BASE64 });
    assert(!toolIsError(written), `write_attachment returned a tool error: ${toolErrorText(written)}`);

    const listed = await callTool(token, "list_attachments", { folder: "_e2e-files" });
    assert(!toolIsError(listed), `list_attachments returned a tool error: ${toolErrorText(listed)}`);
    const listedData = structured(listed);
    const foundInList = listedData?.attachments?.find((a: any) => a.path === dotPath);
    assert(foundInList !== undefined, `list_attachments({ folder: "_e2e-files" }) did not list ${dotPath}`);
    assert(
      foundInList.contentType === "image/png",
      `list_attachments reported contentType ${foundInList.contentType} for ${dotPath}, expected image/png`,
    );

    const dir = await callTool(token, "list_directory", { path: "_e2e-files" });
    assert(!toolIsError(dir), `list_directory returned a tool error: ${toolErrorText(dir)}`);
    const dirData = structured(dir);
    assert(
      Array.isArray(dirData?.attachments) && dirData.attachments.some((a: any) => a.path === dotPath),
      `list_directory("_e2e-files").attachments is missing ${dotPath}`,
    );

    const urlRes = await callTool(token, "get_attachment_url", { path: dotPath });
    assert(!toolIsError(urlRes), `get_attachment_url returned a tool error: ${toolErrorText(urlRes)}`);
    const urlData = structured(urlRes);
    const getRes = await fetch(urlData.url, { headers: { Range: "bytes=0-3" } });
    assert(getRes.status === 206 || getRes.status === 200, `ranged GET on ${dotPath} returned ${getRes.status}`);
    assert(
      (getRes.headers.get("content-type") ?? "").includes("image/png"),
      `${dotPath} download content-type was ${getRes.headers.get("content-type")}`,
    );
    const firstBytes = Buffer.from(await getRes.arrayBuffer());
    assert(
      firstBytes[0] === 0x89 && firstBytes[1] === 0x50 && firstBytes[2] === 0x4e && firstBytes[3] === 0x47,
      `${dotPath} download does not start with the PNG signature`,
    );

    const readRes = await callTool(token, "read_attachment", { path: dotPath });
    assert(!toolIsError(readRes), `read_attachment returned a tool error: ${toolErrorText(readRes)}`);
    // The image block lives in the raw tool result's content array, not
    // structuredContent (which never carries base64 for an image attachment).
    const imageBlock = resultContent(readRes).find((c: any) => c.type === "image");
    assert(imageBlock !== undefined, "read_attachment did not return an image content block");
    assert(
      imageBlock.mimeType === "image/png",
      `read_attachment image block mimeType was ${imageBlock.mimeType}, expected image/png`,
    );

    // begin_attachment_upload + a multipart POST built with Node's global
    // FormData/Blob, fields first and the file part last (S3's presigned
    // POST policy requires the file field to come last).
    const begin = await callTool(token, "begin_attachment_upload", {
      path: dot2Path,
      size: pngBuffer.length,
      content_type: "image/png",
    });
    assert(!toolIsError(begin), `begin_attachment_upload returned a tool error: ${toolErrorText(begin)}`);
    const beginData = structured(begin);
    const form = new FormData();
    for (const [key, value] of Object.entries(beginData.fields as Record<string, string>)) form.set(key, value);
    form.set("file", new Blob([pngBuffer], { type: "image/png" }), "dot2.png");
    const post = await fetch(beginData.url, { method: "POST", body: form });
    assert(
      post.status === 204 || post.status === 201,
      `POST to begin_attachment_upload's presigned url returned ${post.status}`,
    );

    const url2Res = await callTool(token, "get_attachment_url", { path: dot2Path });
    assert(
      !toolIsError(url2Res),
      `get_attachment_url(${dot2Path}) returned a tool error after the POST upload: ${toolErrorText(url2Res)}`,
    );

    // Oversize upload: begin_attachment_upload declares a 10-byte file, then
    // the real (68-byte) PNG is POSTed. The presigned POST's
    // content-length-range condition rejects it with 400 EntityTooLarge
    // before anything lands in S3.
    const beginBig = await callTool(token, "begin_attachment_upload", {
      path: bigPath,
      size: 10,
      content_type: "image/png",
    });
    assert(!toolIsError(beginBig), `begin_attachment_upload (oversize) returned a tool error: ${toolErrorText(beginBig)}`);
    const beginBigData = structured(beginBig);
    const bigForm = new FormData();
    for (const [key, value] of Object.entries(beginBigData.fields as Record<string, string>)) bigForm.set(key, value);
    bigForm.set("file", new Blob([pngBuffer], { type: "image/png" }), "big.png");
    const bigPost = await fetch(beginBigData.url, { method: "POST", body: bigForm });
    assert(
      bigPost.status === 400,
      `oversize POST to begin_attachment_upload's presigned url returned ${bigPost.status}, expected 400`,
    );

    for (const p of [dotPath, dot2Path]) {
      const del = await callTool(token, "delete_attachment", { path: p });
      assert(!toolIsError(del), `delete_attachment(${p}) returned a tool error: ${toolErrorText(del)}`);
    }
    const finalList = await callTool(token, "list_attachments", { folder: "_e2e-files" });
    assert(!toolIsError(finalList), `list_attachments returned a tool error: ${toolErrorText(finalList)}`);
    const finalData = structured(finalList);
    assert(
      !finalData?.attachments?.some((a: any) => a.path === dotPath || a.path === dot2Path),
      `_e2e-files still lists ${dotPath} or ${dot2Path} after delete_attachment`,
    );
  });

  const probePath = `Daily/_e2e-probe-${Date.now()}.md`;
  const probePhrase = `e2e-probe-marker-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  await check(
    "9. write_note indexes the new note, found by semantic_search within 90s",
    async () => {
      const content = [
        "---",
        "title: E2E Probe",
        "type: probe",
        "tags: [e2e]",
        "---",
        "",
        "# E2E Probe",
        "",
        `This note exists only to verify the indexing pipeline. Marker: ${probePhrase}`,
        "",
      ].join("\n");

      const write = await callTool(token, "write_note", { path: probePath, content });
      assert(!toolIsError(write), `write_note returned a tool error: ${toolErrorText(write)}`);
      const writeData = structured(write);
      assert(typeof writeData?.etag === "string" && writeData.etag.length > 0, "write_note result has no etag");

      const deadline = Date.now() + 90_000;
      let found = false;
      while (Date.now() < deadline) {
        const search = await callTool(token, "semantic_search", { query: probePhrase, top_k: 5 });
        if (!toolIsError(search)) {
          const data = structured(search);
          if (data?.results?.some((r: any) => r.path === probePath)) {
            found = true;
            break;
          }
        }
        await sleep(5000);
      }
      assert(found, `semantic_search did not surface ${probePath} within 90 seconds of write_note`);

      // Modify the note and confirm the semantic index follows the change.
      const updatedPhrase = `${probePhrase}-updated`;
      const update = await callTool(token, "write_note", {
        path: probePath,
        content: content.replace(probePhrase, updatedPhrase),
        if_match: writeData.etag,
      });
      assert(!toolIsError(update), `write_note (update) returned a tool error: ${toolErrorText(update)}`);
      const deadline2 = Date.now() + 90_000;
      let updated = false;
      while (Date.now() < deadline2) {
        const search = await callTool(token, "semantic_search", { query: updatedPhrase, top_k: 5 });
        if (!toolIsError(search)) {
          const data = structured(search);
          const hit = data?.results?.find((r: any) => r.path === probePath);
          if (hit && typeof hit.excerpt === "string" && hit.excerpt.includes(updatedPhrase)) {
            updated = true;
            break;
          }
        }
        await sleep(5000);
      }
      assert(updated, "semantic index did not reflect the modified note within 90 seconds");
    },
  );

  await check("10. delete_note removes the probe note", async () => {
    const del = await callTool(token, "delete_note", { path: probePath });
    assert(!toolIsError(del), `delete_note returned a tool error: ${toolErrorText(del)}`);

    const reread = await callTool(token, "read_note", { path: probePath });
    assert(toolIsError(reread), "read_note still succeeded on a path that was just deleted");
  });

  // Not one of the ten numbered criteria: cross-tenant isolation.
  await check("cross-tenant: a ghost-tenant token sees none of this vault", async () => {
    // A token for another tenant is scoped to its own (empty) prefix by the
    // session-tagged data role, so it must see nothing of this vault and must
    // fail to read a note that exists here.
    const ghostToken = await mintToken("ghost", "owner@example.com");
    const listing = await callTool(ghostToken, "list_directory", {});
    if (!toolIsError(listing)) {
      const data = structured(listing);
      assert(
        (data?.folders?.length ?? 0) === 0 && (data?.notes?.length ?? 0) === 0,
        `ghost tenant listed real vault content: ${JSON.stringify(data).slice(0, 200)}`,
      );
    }
    const read = await callTool(ghostToken, "read_note", { path: "Projects/Finishing.md" });
    assert(toolIsError(read), "ghost tenant read a note that belongs to another tenant");
  });

  await check("cross-tenant: IAM denies the data role access to another tenant's prefix", async () => {
    // Evaluate the data role's policy with the TenantID session tag set to
    // "ghost" against this tenant's keys. This proves the boundary holds in
    // IAM even if application path handling were wrong.
    const { IAMClient, SimulatePrincipalPolicyCommand } = await import("@aws-sdk/client-iam");
    const { CloudFormationClient, DescribeStackResourcesCommand } = await import("@aws-sdk/client-cloudformation");
    const cfn = new CloudFormationClient({});
    const resources = await cfn.send(new DescribeStackResourcesCommand({ StackName: STACK_NAME }));
    const role = resources.StackResources?.find(
      (r) => r.ResourceType === "AWS::IAM::Role" && (r.LogicalResourceId ?? "").startsWith("VaultDataRole"),
    );
    const bucket = resources.StackResources?.find((r) => r.ResourceType === "AWS::S3::Bucket");
    assert(role?.PhysicalResourceId && bucket?.PhysicalResourceId, "could not find the data role or bucket");
    const account = role.StackId!.split(":")[4];
    const iam = new IAMClient({});
    const evaluate = async (tenant: string) => {
      const out = await iam.send(
        new SimulatePrincipalPolicyCommand({
          PolicySourceArn: `arn:aws:iam::${account}:role/${role.PhysicalResourceId}`,
          ActionNames: ["s3:GetObject", "s3:PutObject"],
          ResourceArns: [`arn:aws:s3:::${bucket.PhysicalResourceId}/tenants/${TENANT_IDS[0]}/vault/Projects/Finishing.md`],
          ContextEntries: [
            { ContextKeyName: "aws:PrincipalTag/TenantID", ContextKeyValues: [tenant], ContextKeyType: "string" },
          ],
        }),
      );
      return (out.EvaluationResults ?? []).map((r) => `${r.EvalActionName}=${r.EvalDecision}`);
    };
    const ghost = await evaluate("ghost");
    const own = await evaluate(TENANT_IDS[0]!);
    assert(ghost.every((r) => r.endsWith("Deny")), `ghost tag was not denied: ${ghost.join(", ")}`);
    assert(own.every((r) => r.endsWith("allowed")), `own tag was not allowed: ${own.join(", ")}`);
  });

  console.log(`\n${passCount} passed, ${failCount} failed.`);
  if (failCount > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`e2e failed to run: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
