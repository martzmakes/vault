// Headless end-to-end check of the vault viewer MCP App.
//
// A local node:http server serves the viewer (src/mcp/viewer.html.ts
// VIEWER_HTML) and a tiny host page whose script (test/app/viewer-host.ts,
// bundled here with esbuild) runs the real MCP Apps host side:
// @modelcontextprotocol/ext-apps/app-bridge's AppBridge over a
// PostMessageTransport to the viewer iframe. The bridge's tools/call handler
// is forwarded to Node (Playwright exposeFunction), where an MCP Client talks
// to the real McpServer (buildServer) over an InMemoryTransport, backed by
// createFakeDeps seeded with sample-vault/.
//
// Flow: open the host page, deliver open_vault_viewer's tool-input/tool-result
// for "Projects/Walnut Coffee Table.md" through the bridge, wait for the note
// to render, click the [[Wood Species Notes#Walnut]] wikilink, and assert the
// viewer shows that note and the server received read_note for the resolved
// path.
//
// Browser: Playwright Chromium from /opt/pw-browsers when present
// (PLAYWRIGHT_BROWSERS_PATH), else Playwright's default cache, else the
// system Chrome (channel "chrome"). With none available the test is skipped,
// not failed.
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { Browser } from "playwright";
import { buildServer } from "../../src/mcp/server.js";
import { resetEntitlementsCache } from "../../src/mcp/tools.js";
import { resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { VIEWER_HTML } from "../../src/mcp/viewer.html.js";
import { createFakeDeps, sampleVaultSeed } from "../mcp/fakes.js";

const PW_BROWSERS = "/opt/pw-browsers";
const START_PATH = "Projects/Walnut Coffee Table.md";
const LINKED_PATH = "Resources/Wood Species Notes.md";

const HOST_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><title>viewer e2e host</title></head>
<body><iframe id="app" style="width:1000px;height:700px;border:0"></iframe>
<script src="/host.js"></script></body></html>`;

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
    entryPoints: [fileURLToPath(new URL("./viewer-host.ts", import.meta.url))],
    bundle: true,
    format: "iife",
    target: "es2022",
    platform: "browser",
    write: false,
  });
  return result.outputFiles[0]!.text;
}

describe("vault viewer (headless browser)", () => {
  let browser: Browser | null = null;
  let skipReason = "";
  let http: Server | null = null;
  let baseUrl = "";

  beforeAll(async () => {
    ({ browser, reason: skipReason } = await launchBrowser());
    if (!browser) {
      console.warn(`[viewer.e2e] skipping: ${skipReason}`);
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
  });

  it("renders a note from open_vault_viewer and follows a wikilink via read_note", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    resetVaultViewCache();
    const fake = createFakeDeps(sampleVaultSeed());
    // createFakeDeps only seeds its default vault under tenant "tenant-1"; give this test's own
    // tenant id the same vault-1 default so open_vault_viewer/read_note can resolve it.
    fake.tenants.setVault("tenant-e2e", { vaultId: "vault-1", name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    fake.tenants.setTenant("tenant-e2e", { plan: "pro", unmetered: true, defaultVaultId: "vault-1" });
    const server = buildServer({ tenantId: "tenant-e2e", subject: "e2e@example.com", scopes: ["mcp"], clientId: null }, fake.deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "viewer-e2e-host", version: "0.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const serverCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    try {
      await page.exposeFunction("__callServerTool", async (params: { name: string; arguments?: Record<string, unknown> }) => {
        serverCalls.push(params);
        return client.callTool(params);
      });

      await page.goto(`${baseUrl}/`);
      await page.waitForFunction(() => (window as unknown as { __appInitialized?: boolean }).__appInitialized === true, null, {
        timeout: 15_000,
      });

      // What the host would do after the model calls open_vault_viewer.
      const args = { path: START_PATH };
      const toolResult = await client.callTool({ name: "open_vault_viewer", arguments: args });
      await page.evaluate(
        ([a, r]) =>
          (
            window as unknown as { __deliverToolResult: (a: unknown, r: unknown) => Promise<void> }
          ).__deliverToolResult(a, r),
        [args, toolResult] as const,
      );

      const viewer = page.frameLocator("#app");
      // The single stable "first render happened" signal (checklist §7):
      // capture/e2e pipelines wait on this instead of DOM mutation timers.
      // Note: the tree and the note load in parallel, so this can flip on
      // from either render — the polls below wait for the note specifically.
      await viewer.locator('body[data-testid="widget-ready"]').waitFor({ timeout: 15_000 });

      // Defect 2 (empty left pane): open_vault_viewer was called with a path
      // (not the vault root), yet the folder tree still loads the top-level
      // folders — it no longer depends on the opened note.
      await expect
        .poll(() => viewer.locator("#sidebar").isHidden(), { timeout: 15_000 })
        .toBe(false);
      await expect
        .poll(() => viewer.locator("#sidebar button.folder").allTextContents(), { timeout: 15_000 })
        .toEqual(expect.arrayContaining([expect.stringContaining("Projects"), expect.stringContaining("Resources")]));

      // Defect 3 (duplicate header): the note's location shows once, as a
      // "folder › note name" breadcrumb in the top bar, not repeated as the
      // first line of content.
      await expect.poll(() => viewer.locator("#breadcrumb").textContent(), { timeout: 15_000 }).toBe(
        "Projects › Walnut Coffee Table",
      );
      await expect.poll(() => viewer.locator(".note-path").count()).toBe(0);
      await expect
        .poll(() =>
          viewer
            .locator(".note")
            .first()
            .evaluate((el, path) => el.textContent?.trimStart().startsWith(path) ?? false, START_PATH),
        )
        .toBe(false);
      await expect.poll(() => viewer.locator(".note-body h1").first().textContent()).toBe("Walnut Coffee Table");

      await viewer.locator('.wikilink[data-target="Wood Species Notes"]').first().click();

      await expect.poll(() => viewer.locator("#breadcrumb").textContent(), { timeout: 15_000 }).toBe(
        "Resources › Wood Species Notes",
      );
      await expect.poll(() => viewer.locator(".note-body h1").first().textContent()).toBe("Wood Species Notes");

      const readNotes = serverCalls.filter((c) => c.name === "read_note").map((c) => c.arguments?.path);
      expect(readNotes).toEqual([START_PATH, LINKED_PATH]);
      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await client.close();
    }
  }, 60_000);

  it("stays in the vault open_vault_viewer was asked for: every read_note/list_directory carries the resolved vault", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    resetVaultViewCache();
    resetEntitlementsCache();
    const fake = createFakeDeps(sampleVaultSeed());
    fake.tenants.setVault("tenant-e2e-v2", { vaultId: "vault-1", name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    fake.tenants.setVault("tenant-e2e-v2", { vaultId: "vault-2", name: "Work", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    fake.tenants.setTenant("tenant-e2e-v2", { plan: "pro", unmetered: true, defaultVaultId: "vault-1" });
    // vault-2 holds a note at the same path as vault-1's START_PATH, with different content.
    await fake.deps.stores("vault-2").vault.write(START_PATH, "# Work Copy\n\nOnly in the Work vault.\n");
    const server = buildServer({ tenantId: "tenant-e2e-v2", subject: "e2e@example.com", scopes: ["mcp"], clientId: null }, fake.deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "viewer-e2e-host-v2", version: "0.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const serverCalls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    const page = await browser.newPage();
    try {
      await page.exposeFunction("__callServerTool", async (params: { name: string; arguments?: Record<string, unknown> }) => {
        serverCalls.push(params);
        return client.callTool(params);
      });
      await page.goto(`${baseUrl}/`);
      await page.waitForFunction(() => (window as unknown as { __appInitialized?: boolean }).__appInitialized === true, null, {
        timeout: 15_000,
      });

      const args = { path: START_PATH, vault: "Work" };
      const toolResult = await client.callTool({ name: "open_vault_viewer", arguments: args });
      expect(toolResult.structuredContent).toEqual({ path: START_PATH, vault: "vault-2" });
      await page.evaluate(
        ([a, r]) =>
          (
            window as unknown as { __deliverToolResult: (a: unknown, r: unknown) => Promise<void> }
          ).__deliverToolResult(a, r),
        [args, toolResult] as const,
      );

      const viewer = page.frameLocator("#app");
      await expect.poll(() => viewer.locator(".note-body h1").first().textContent(), { timeout: 15_000 }).toBe("Work Copy");
      await expect
        .poll(() => serverCalls.filter((c) => c.name === "list_directory" && c.arguments?.vault === "vault-2").length, { timeout: 15_000 })
        .toBeGreaterThan(0);
      const reads = serverCalls.filter((c) => c.name === "read_note");
      expect(reads.length).toBeGreaterThan(0);
      expect(reads.every((c) => c.arguments?.vault === "vault-2")).toBe(true);
    } finally {
      await page.close();
      await client.close();
    }
  }, 60_000);

  it("renders a ![[...]] image embed inline and a plain wikilink to the same attachment as an attachment-link, and leaves #tags as plain text", async (ctx) => {
    if (!browser) {
      ctx.skip(skipReason);
      return;
    }

    resetVaultViewCache();
    const fake = createFakeDeps(sampleVaultSeed());
    // Same fix as above: seed this test's tenant with the vault-1 default.
    fake.tenants.setVault("tenant-e2e-embed", { vaultId: "vault-1", name: "Main", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" });
    fake.tenants.setTenant("tenant-e2e-embed", { plan: "pro", unmetered: true, defaultVaultId: "vault-1" });
    const server = buildServer({ tenantId: "tenant-e2e-embed", subject: "e2e@example.com", scopes: ["mcp"], clientId: null }, fake.deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "viewer-e2e-host-embed", version: "0.0.0" });
    await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

    const EMBED_PATH = "Resources/Shop Map.md"; // contains ![[map.png]] and a plain [[map.png]] reference
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));
    try {
      await page.exposeFunction("__callServerTool", async (params: { name: string; arguments?: Record<string, unknown> }) =>
        client.callTool(params),
      );

      await page.goto(`${baseUrl}/`);
      await page.waitForFunction(() => (window as unknown as { __appInitialized?: boolean }).__appInitialized === true, null, {
        timeout: 15_000,
      });

      const args = { path: EMBED_PATH };
      const toolResult = await client.callTool({ name: "open_vault_viewer", arguments: args });
      await page.evaluate(
        ([a, r]) =>
          (
            window as unknown as { __deliverToolResult: (a: unknown, r: unknown) => Promise<void> }
          ).__deliverToolResult(a, r),
        [args, toolResult] as const,
      );

      const viewer = page.frameLocator("#app");
      await viewer.locator('body[data-testid="widget-ready"]').waitFor({ timeout: 15_000 });
      await expect.poll(() => viewer.locator("#breadcrumb").textContent(), { timeout: 15_000 }).toBe(
        "Resources › Shop Map",
      );

      // The embed renders inline as an <img> (attachments) — the viewer has
      // no way to fetch an attachment URL, so it carries no `src`, but it's no
      // longer the old read-only chip either.
      const embed = viewer.locator(".embed-image");
      await expect.poll(() => embed.count()).toBe(1);
      await expect.poll(() => embed.first().getAttribute("data-attachment")).toBe("map.png");
      await expect.poll(() => embed.first().getAttribute("alt")).toBe("map.png");
      await expect.poll(() => embed.first().evaluate((el) => el.tagName)).toBe("IMG");

      // The plain (non-embed) [[map.png]] reference later in the note is an
      // attachment-link button, not a note wikilink (attachments).
      const link = viewer.locator('.attachment-link[data-attachment="map.png"]');
      await expect.poll(() => link.count()).toBe(1);
      await expect.poll(() => viewer.locator('.wikilink[data-target="map.png"]').count()).toBe(0);

      // Clicking it does nothing in the viewer: no navigation, no server call
      // (the viewer only wires up `.wikilink` clicks — see app/viewer/main.ts).
      const breadcrumbBefore = await viewer.locator("#breadcrumb").textContent();
      await link.first().click({ force: true });
      await page.waitForTimeout(200);
      expect(await viewer.locator("#breadcrumb").textContent()).toBe(breadcrumbBefore);

      // Standard inline #tags at the end of the note stay plain text, not links.
      const bodyText = (await viewer.locator(".note-body").first().textContent()) ?? "";
      expect(bodyText).toContain("#woodworking");
      await expect.poll(() => viewer.locator(".wikilink", { hasText: "#woodworking" }).count()).toBe(0);

      expect(pageErrors).toEqual([]);
    } finally {
      await page.close();
      await client.close();
    }
  }, 60_000);
});
