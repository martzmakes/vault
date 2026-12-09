// Headless end-to-end check of the vault viewer's live behaviour (ADR 0012):
// the viewer sits open (as in a thread side panel) while the "main chat" —
// this test, through the same MCP client — edits, deletes and creates notes;
// the viewer must follow those edits in place. Also covers the OpenAI host
// extensions it feature-detects: ui/update-model-context (with removal),
// ui/message drafts, deep-link host-context changes, editing through
// write_note with if_match, and the .md file entrypoint's text read,
// resources/subscribe, notifications/resources/updated and
// openai/resources/write.
//
// Same harness as viewer.e2e.test.ts (real McpServer over an
// InMemoryTransport, fakes seeded from sample-vault/), with
// test/app/viewer-live-host.ts as the host. Skipped without Chromium.
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Browser, FrameLocator, Page } from "playwright";
import { buildServer } from "../../src/mcp/server.js";
import { resetEntitlementsCache } from "../../src/mcp/tools.js";
import { resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { VIEWER_HTML } from "../../src/mcp/viewer.html.js";
import { createFakeDeps, sampleVaultSeed } from "../mcp/fakes.js";

const PW_BROWSERS = "/opt/pw-browsers";
const START_PATH = "Projects/Walnut Coffee Table.md";
const LINKED_PATH = "Resources/Wood Species Notes.md";
const FILE_URI = "host-resource://attached-notes";

const HOST_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>viewer live e2e host</title></head>
<body><iframe id="app" style="width:1000px;height:700px;border:0"></iframe>
<script src="/host.js"></script></body></html>`;

type HostWindow = Window & Record<string, any>;

async function launchBrowser(): Promise<{ browser: Browser | null; reason: string }> {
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

async function bundleHostScript(): Promise<string> {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("./viewer-live-host.ts", import.meta.url))],
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    write: false,
  });
  return result.outputFiles[0]!.text;
}

describe("vault viewer live behaviour (headless browser)", () => {
  let browser: Browser | null = null;
  let skipReason = "";
  let http: Server | null = null;
  let baseUrl = "";

  beforeAll(async () => {
    ({ browser, reason: skipReason } = await launchBrowser());
    if (!browser) {
      console.warn(`[viewer-live.e2e] skipping: ${skipReason}`);
      return;
    }
    const hostJs = await bundleHostScript();
    http = createServer((req, res) => {
      const routes: Record<string, [string, string]> = {
        "/": ["text/html", HOST_HTML],
        "/host.js": ["text/javascript", hostJs],
        "/viewer.html": ["text/html", VIEWER_HTML],
      };
      const route = routes[(req.url ?? "/").split("?")[0]!];
      if (!route) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": `${route[0]}; charset=utf-8` }).end(route[1]);
    });
    await new Promise<void>((resolve) => http!.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => (http ? http.close(() => resolve()) : resolve()));
    resetVaultViewCache();
    resetEntitlementsCache();
  });

  /** A fresh tenant + server + client (the "main chat"), the host page, and the viewer opened by open_vault_viewer(args). */
  async function openViewer(tenantId: string, args: Record<string, unknown>, opts: { hostFile?: string } = {}) {
    resetVaultViewCache();
    resetEntitlementsCache();
    const fake = createFakeDeps(sampleVaultSeed());
    fake.tenants.setVault(tenantId, { vaultId: "vault-1", name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    fake.tenants.setTenant(tenantId, { plan: "pro", unmetered: true, defaultVaultId: "vault-1" });
    // Fast live checks so the test is quick (the setting's floor is 2 s).
    await fake.tenants.updateSettings(tenantId, { viewerRefreshSeconds: 2 });
    const server = buildServer({ tenantId, subject: "e2e@example.test", scopes: ["mcp"], clientId: null }, fake.deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const chat = new Client({ name: "viewer-live-e2e", version: "0.0.0" });
    await Promise.all([chat.connect(clientTransport), server.connect(serverTransport)]);

    const serverCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const page = await browser!.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    await page.exposeFunction("__callServerTool", async (params: { name: string; arguments?: Record<string, unknown> }) => {
      serverCalls.push(params);
      return chat.callTool(params);
    });
    await page.goto(`${baseUrl}/`);
    await page.waitForFunction(() => (window as unknown as HostWindow).__appInitialized === true, null, { timeout: 15_000 });
    if (opts.hostFile !== undefined) {
      await page.evaluate(([uri, text]) => (window as unknown as HostWindow).__setHostFile(uri, text), [FILE_URI, opts.hostFile] as const);
    }
    const toolResult = await chat.callTool({ name: "open_vault_viewer", arguments: args });
    await page.evaluate(
      ([a, r]) => (window as unknown as HostWindow).__deliverToolResult(a, r),
      [args, toolResult] as const,
    );
    const viewer = page.frameLocator("#app");
    return { fake, chat, page, viewer, serverCalls, pageErrors };
  }

  const host = <T>(page: Page, key: string) => page.evaluate((k) => (window as unknown as HostWindow)[k], key) as Promise<T>;
  const h1 = (viewer: FrameLocator) => viewer.locator(".note-body h1").first().textContent();

  it("re-renders the open note in place when the chat writes it, and keeps the chat's context on the new etag", async (ctx) => {
    if (!browser) return ctx.skip(skipReason);
    const { chat, page, viewer, serverCalls, pageErrors } = await openViewer("tenant-live-1", { path: START_PATH });
    try {
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Walnut Coffee Table");
      await expect.poll(() => viewer.locator("#live").isVisible()).toBe(true);

      // The model context names the open note: one visible titled attachment and one background block.
      await expect.poll(async () => (await host<unknown[]>(page, "__modelContexts")).length, { timeout: 10_000 }).toBeGreaterThan(0);
      const first = (await host<any[]>(page, "__modelContexts")).at(-1);
      expect(first.content[0]).toMatchObject({ type: "text", text: START_PATH, _meta: { "openai/title": "Walnut Coffee Table", "openai/group": { title: "Vault viewer" } } });
      expect(first.content[0]._meta["openai/thumbnail"].src).toMatch(/^data:image\/svg\+xml;base64,/);
      expect(first.content[1].annotations).toEqual({ audience: ["assistant"] });
      expect(first.content[1].text).toContain(`if_match "${first.structuredContent.vaultViewer.etag}"`);

      // The "main chat" edits the note while the viewer stays open.
      const read = await chat.callTool({ name: "read_note", arguments: { path: START_PATH } });
      const etag = (read.structuredContent as { etag: string }).etag;
      const raw = (read.structuredContent as { raw: string }).raw;
      const written = await chat.callTool({
        name: "write_note",
        arguments: { path: START_PATH, content: raw.replace("# Walnut Coffee Table", "# Walnut Coffee Table (v2)"), if_match: etag },
      });
      expect(written.isError).toBeFalsy();

      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Walnut Coffee Table (v2)");
      await expect.poll(() => viewer.locator("#status").textContent()).toMatch(/^Updated /);
      expect(serverCalls.some((c) => c.name === "get_note_version")).toBe(true);
      const newEtag = (written.structuredContent as { etag: string }).etag;
      await expect
        .poll(async () => (await host<any[]>(page, "__modelContexts")).at(-1).structuredContent.vaultViewer.etag, { timeout: 10_000 })
        .toBe(newEtag);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await chat.close();
    }
  }, 60_000);

  it("respects the user removing the attachment, re-attaches for the next note, and drafts an Ask message", async (ctx) => {
    if (!browser) return ctx.skip(skipReason);
    const { chat, page, viewer, pageErrors } = await openViewer("tenant-live-2", { path: START_PATH });
    try {
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Walnut Coffee Table");
      await expect.poll(async () => (await host<unknown[]>(page, "__modelContexts")).length, { timeout: 10_000 }).toBe(1);

      // The user removes the attachment in the composer.
      await page.evaluate(() => (window as unknown as HostWindow).__hostContextChange({ "openai/modelContext": null }));
      // A chat edit changes the etag; the viewer re-renders but does not re-attach the dismissed note.
      const read = await chat.callTool({ name: "read_note", arguments: { path: START_PATH } });
      await chat.callTool({
        name: "write_note",
        arguments: { path: START_PATH, content: `${(read.structuredContent as { raw: string }).raw}\nAppended.\n` },
      });
      await expect.poll(() => viewer.locator(".note-body").first().textContent(), { timeout: 15_000 }).toContain("Appended.");
      expect((await host<unknown[]>(page, "__modelContexts")).length).toBe(1);

      // Opening another note attaches that one.
      await viewer.locator('.wikilink[data-target="Wood Species Notes"]').first().click();
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Wood Species Notes");
      await expect
        .poll(async () => (await host<any[]>(page, "__modelContexts")).at(-1)?.structuredContent?.vaultViewer?.path, { timeout: 10_000 })
        .toBe(LINKED_PATH);

      // "Ask" drops the note into the composer without sending.
      await viewer.locator("#ask").click();
      await expect.poll(async () => (await host<unknown[]>(page, "__messages")).length).toBe(1);
      const message = (await host<any[]>(page, "__messages"))[0];
      expect(message._meta).toEqual({ "openai/message": { target: "active", send: false } });
      expect(message.content[0]).toMatchObject({ type: "text", text: `[[${LINKED_PATH}]]`, _meta: { "openai/title": "Wood Species Notes" } });
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await chat.close();
    }
  }, 60_000);

  it("shows a deleted note as gone and clears the chat context; a deep link navigates in place", async (ctx) => {
    if (!browser) return ctx.skip(skipReason);
    const { chat, page, viewer, pageErrors } = await openViewer("tenant-live-3", { path: START_PATH });
    try {
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Walnut Coffee Table");
      await chat.callTool({ name: "delete_note", arguments: { path: START_PATH } });
      await expect.poll(() => viewer.locator("#notice").textContent(), { timeout: 15_000 }).toContain("was deleted or moved");
      await expect.poll(async () => (await host<any[]>(page, "__modelContexts")).at(-1)?.content, { timeout: 10_000 }).toEqual([]);

      await page.evaluate((p) => (window as unknown as HostWindow).__hostContextChange({ "openai/deepLink": { url: `/?path=${encodeURIComponent(p)}` } }), LINKED_PATH);
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Wood Species Notes");
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await chat.close();
    }
  }, 60_000);

  it("edits a note with if_match, and warns instead of clobbering when the chat writes mid-edit", async (ctx) => {
    if (!browser) return ctx.skip(skipReason);
    const { fake, chat, page, viewer, serverCalls, pageErrors } = await openViewer("tenant-live-4", { path: START_PATH });
    try {
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Walnut Coffee Table");
      await viewer.locator("#edit").click();
      const textarea = viewer.locator(".editor textarea");
      await textarea.fill("# Edited in the viewer\n");
      await viewer.locator('[data-editor="save"]').click();
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Edited in the viewer");
      const save = serverCalls.find((c) => c.name === "write_note");
      expect(save?.arguments?.if_match).toEqual(expect.any(String));
      expect((await fake.vault.read(START_PATH))?.content).toBe("# Edited in the viewer\n");

      // Start another edit; the chat writes meanwhile; the viewer warns rather than overwriting.
      await viewer.locator("#edit").click();
      await textarea.fill("# Mine\n");
      await chat.callTool({ name: "write_note", arguments: { path: START_PATH, content: "# Theirs\n" } });
      await expect.poll(() => viewer.locator("#notice").textContent(), { timeout: 15_000 }).toContain("changed elsewhere while you were editing");
      await viewer.locator('#notice button', { hasText: "Keep editing" }).click();
      await viewer.locator('[data-editor="save"]').click();
      await expect.poll(() => viewer.locator("#notice").textContent(), { timeout: 10_000 }).toContain("changed since you started editing");
      expect((await fake.vault.read(START_PATH))?.content).toBe("# Theirs\n");
      await viewer.locator('#notice button', { hasText: "Overwrite with mine" }).click();
      await expect.poll(async () => (await fake.vault.read(START_PATH))?.content, { timeout: 10_000 }).toBe("# Mine\n");
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await chat.close();
    }
  }, 60_000);

  it("reads an attached .md file as text, subscribes, follows host updates, and saves with openai/resources/write", async (ctx) => {
    if (!browser) return ctx.skip(skipReason);
    const { chat, page, viewer, pageErrors } = await openViewer(
      "tenant-live-5",
      { file: { name: "attached.md", resourceUri: FILE_URI } },
      { hostFile: "---\nstatus: draft\n---\n# Attached\n\nFirst version.\n" },
    );
    try {
      await expect.poll(() => h1(viewer), { timeout: 15_000 }).toBe("Attached");
      const reads = await host<any[]>(page, "__resourceReads");
      expect(reads[0]).toMatchObject({ uri: FILE_URI, _meta: { "openai/resource": { representation: "text" } } });
      await expect.poll(() => host<string[]>(page, "__subscriptions")).toEqual([FILE_URI]);
      await expect.poll(() => viewer.locator(".raw-resource").first().textContent()).toBe("status: draft");

      // The file changes on the host (e.g. the chat edited it): the viewer follows the notification.
      await page.evaluate((uri) => {
        const w = window as unknown as HostWindow;
        w.__setHostFile(uri, "# Attached\n\nSecond version.\n");
        return w.__notifyResourceUpdated(uri);
      }, FILE_URI);
      await expect.poll(() => viewer.locator(".note-body").first().textContent(), { timeout: 10_000 }).toContain("Second version.");

      // Edit and save through the host.
      await viewer.locator("#edit").click();
      await viewer.locator(".editor textarea").fill("# Attached\n\nThird version.\n");
      await viewer.locator('[data-editor="save"]').click();
      await expect.poll(() => viewer.locator(".note-body").first().textContent(), { timeout: 10_000 }).toContain("Third version.");
      const writes = await host<any[]>(page, "__resourceWrites");
      expect(writes).toEqual([{ uri: FILE_URI, text: "# Attached\n\nThird version.\n", ifMatch: "v2" }]);
      expect((await host<Record<string, { text: string }>>(page, "__hostFiles"))[FILE_URI]?.text).toBe("# Attached\n\nThird version.\n");
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await chat.close();
    }
  }, 60_000);
});
