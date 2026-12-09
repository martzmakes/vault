// The live-viewer / OpenAI-extension server surface (ADR 0012):
// get_note_version, search_mentions + the vault:// note resource template,
// get_settings / update_settings, and the capabilities that advertise them.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildServer } from "../../src/mcp/server.js";
import { resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { resetEntitlementsCache, UI_CALLS_PER_MINUTE } from "../../src/mcp/tools.js";
import { monthKey } from "../../src/mcp/entitlements.js";
import { noteResourceUri, parseNoteResourceUri, rankMentions } from "../../src/mcp/mentions.js";
import { parseSettingsUpdate, settingsReadResult, DEFAULT_SETTINGS } from "../../src/mcp/settings.js";
import { createFakeDeps, type FakeDeps } from "./fakes.js";
import type { AuthContext, GraphNote } from "../../src/core/types.js";

const ctx: AuthContext = { tenantId: "tenant-1", subject: "owner@example.test", scopes: ["mcp"], clientId: "test-client" };

const SEED = {
  "Projects/Roadmap.md": ["---", "title: Roadmap", "aliases: [Plan]", "---", "# Roadmap", "", "Body.", ""].join("\n"),
  "Projects/Road Trip.md": ["# Road Trip", ""].join("\n"),
  "Journal/2026-09-01.md": ["# Daily Note", "", "See [[Projects/Roadmap]].", ""].join("\n"),
};

async function connect(deps: FakeDeps["deps"]) {
  const server = buildServer(ctx, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

type Structured = Record<string, any>;

describe("live viewer and OpenAI extensions", () => {
  let fake: FakeDeps;

  beforeEach(() => {
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED);
  });
  afterEach(() => {
    resetVaultViewCache();
    resetEntitlementsCache();
  });

  describe("capabilities", () => {
    it("advertises openai/settings and openai/mentions under extensions and experimental", async () => {
      const client = await connect(fake.deps);
      const caps = client.getServerCapabilities() as Structured;
      for (const where of ["extensions", "experimental"]) {
        expect(caps[where]["openai/settings"]).toEqual({ readTool: "get_settings", updateTool: "update_settings" });
        expect(caps[where]["openai/mentions"]).toEqual({ searchTool: "search_mentions" });
      }
    });

    it("marks get_note_version and search_mentions app-visible and read-only", async () => {
      const client = await connect(fake.deps);
      const { tools } = await client.listTools();
      for (const name of ["get_note_version", "search_mentions"]) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?._meta?.ui).toEqual({ visibility: ["app"] });
        expect(tool?.annotations?.readOnlyHint).toBe(true);
      }
      const read = tools.find((t) => t.name === "get_settings");
      expect(read?.annotations?.readOnlyHint).toBe(true);
      expect(read?.outputSchema).toBeDefined();
    });
  });

  describe("sidebar (global) and thread entrypoints", () => {
    it("open_vault_viewer declares global/thread/file entrypoints with a short title and an icon, and accepts {}", async () => {
      const client = await connect(fake.deps);
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "open_vault_viewer");
      expect(tool?.title).toBe("Vault");
      expect(tool?.icons).toEqual([{ src: "https://localhost/favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] }]);
      expect((tool?._meta?.["openai/ui"] as { entrypoints: unknown[] }).entrypoints).toEqual([
        { type: "global" },
        { type: "thread" },
        { type: "file", extensions: [".md"] },
      ]);
      const opened = await client.callTool({ name: "open_vault_viewer", arguments: {} });
      expect(opened.isError).toBeFalsy();
      expect(opened.structuredContent).toEqual({ path: null, vault: "vault-1" });
    });

    it("serverInfo carries the fallback icon", async () => {
      const client = await connect(fake.deps);
      expect(client.getServerVersion()?.icons).toEqual([{ src: "https://localhost/favicon.svg", mimeType: "image/svg+xml", sizes: ["any"] }]);
    });
  });

  describe("get_note_version", () => {
    it("returns the etag read_note reports, and tracks a write", async () => {
      const client = await connect(fake.deps);
      const read = await client.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
      const v1 = await client.callTool({ name: "get_note_version", arguments: { path: "Projects/Roadmap.md" } });
      expect((v1.structuredContent as Structured).etag).toBe((read.structuredContent as Structured).etag);
      expect((v1.structuredContent as Structured).exists).toBe(true);

      await client.callTool({ name: "write_note", arguments: { path: "Projects/Roadmap.md", content: "# Roadmap\n\nEdited from chat.\n" } });
      const v2 = await client.callTool({ name: "get_note_version", arguments: { path: "Projects/Roadmap.md" } });
      expect((v2.structuredContent as Structured).etag).not.toBe((v1.structuredContent as Structured).etag);
    });

    it("reports exists=false for a deleted note", async () => {
      const client = await connect(fake.deps);
      await client.callTool({ name: "delete_note", arguments: { path: "Projects/Road Trip.md" } });
      const v = await client.callTool({ name: "get_note_version", arguments: { path: "Projects/Road Trip.md" } });
      expect(v.isError).toBeFalsy();
      expect(v.structuredContent).toEqual({ path: "Projects/Road Trip.md", exists: false, etag: null });
    });

    it("never counts against the monthly allowance or the shared per-minute rate", async () => {
      fake.tenants.setTenant("tenant-1", { unmetered: false });
      const client = await connect(fake.deps);
      for (let i = 0; i < 5; i++) await client.callTool({ name: "get_note_version", arguments: { path: "Projects/Roadmap.md" } });
      const usage = await fake.deps.tenants.getUsage("tenant-1", monthKey(new Date()));
      expect(usage.agentOperations).toBe(0);
      expect([...fake.tenants.rates.keys()].filter((k) => k.startsWith("tenant-1#"))).toEqual([]);
    });

    it("is capped per client per minute by the UI guard", async () => {
      const client = await connect(fake.deps);
      for (let i = 0; i < UI_CALLS_PER_MINUTE; i++) {
        const r = await client.callTool({ name: "get_note_version", arguments: { path: "Projects/Roadmap.md" } });
        expect(r.isError).toBeFalsy();
      }
      const limited = await client.callTool({ name: "get_note_version", arguments: { path: "Projects/Roadmap.md" } });
      expect(limited.isError).toBe(true);
      expect((limited.structuredContent as Structured).code).toBe("RATE_LIMITED");
    });
  });

  describe("search_mentions and vault:// resources", () => {
    it("returns resource links ranked title-prefix first", async () => {
      const client = await connect(fake.deps);
      const r = await client.callTool({ name: "search_mentions", arguments: { query: "road" } });
      const items = (r.structuredContent as Structured).items as Structured[];
      expect(items.map((i) => i.description)).toEqual(["Projects/Roadmap.md", "Projects/Road Trip.md"]);
      expect(items[0]).toMatchObject({
        type: "resource_link",
        uri: "vault://vault-1/Projects/Roadmap.md",
        name: "Roadmap",
        mimeType: "text/markdown",
      });
    });

    it("matches aliases", async () => {
      const client = await connect(fake.deps);
      const r = await client.callTool({ name: "search_mentions", arguments: { query: "plan" } });
      expect(((r.structuredContent as Structured).items as Structured[])[0]?.description).toBe("Projects/Roadmap.md");
    });

    it("a mentioned link reads back as the note's Markdown with its etag", async () => {
      const client = await connect(fake.deps);
      const uri = noteResourceUri("vault-1", "Projects/Road Trip.md");
      expect(uri).toBe("vault://vault-1/Projects/Road%20Trip.md");
      const res = await client.readResource({ uri });
      const content = res.contents[0] as Structured;
      expect(content.mimeType).toBe("text/markdown");
      expect(content.text).toBe(SEED["Projects/Road Trip.md"]);
      expect(content._meta["openai/resource"].etag).toEqual(expect.any(String));
    });

    it("parseNoteResourceUri inverts noteResourceUri and rejects other schemes", () => {
      expect(parseNoteResourceUri(noteResourceUri("v 1", "A/B c#.md"))).toEqual({ vaultId: "v 1", path: "A/B c#.md" });
      expect(parseNoteResourceUri("ui://obsidian-vault/viewer")).toBeNull();
      expect(parseNoteResourceUri("vault://only-vault")).toBeNull();
    });

    it("rankMentions lists the most recent notes for an empty query", () => {
      const note = (path: string, modified: string): GraphNote =>
        ({ path, title: path, aliases: [], tags: [], headings: [], outlinks: [], modified }) as GraphNote;
      const ranked = rankMentions([note("a.md", "2026-01-01"), note("b.md", "2026-03-01"), note("c.md", "2026-02-01")], " ");
      expect(ranked.map((n) => n.path)).toEqual(["b.md", "c.md", "a.md"]);
    });
  });

  describe("structured settings", () => {
    it("get_settings returns a value for every schema property and groups them", async () => {
      const client = await connect(fake.deps);
      const r = await client.callTool({ name: "get_settings", arguments: {} });
      const s = r.structuredContent as Structured;
      expect(Object.keys(s.values).sort()).toEqual(Object.keys(s.schema.properties).sort());
      expect(s.values).toEqual({ live_updates: true, refresh_seconds: 5, share_open_note: true, default_vault: "Main" });
      expect(s.layout.map((g: Structured) => g.title)).toEqual(["Vault viewer", "Vaults"]);
      expect(s.layout[0].items).toContainEqual({ kind: "tool", tool: "open_vault_viewer", description: expect.any(String) });
    });

    it("update_settings persists only the changed keys and returns every value", async () => {
      const client = await connect(fake.deps);
      const r = await client.callTool({ name: "update_settings", arguments: { set: { live_updates: false, refresh_seconds: 15 } } });
      expect(r.isError).toBeFalsy();
      expect((r.structuredContent as Structured).values).toEqual({
        live_updates: false,
        refresh_seconds: 15,
        share_open_note: true,
        default_vault: "Main",
      });
      expect(fake.tenants.settings.get("tenant-1")).toEqual({ viewerLiveUpdates: false, viewerRefreshSeconds: 15 });
      const again = await client.callTool({ name: "get_settings", arguments: {} });
      expect((again.structuredContent as Structured).values.refresh_seconds).toBe(15);
    });

    it("update_settings switches the default vault by name", async () => {
      fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: "x", updatedAt: "x" });
      const client = await connect(fake.deps);
      const r = await client.callTool({ name: "update_settings", arguments: { set: { default_vault: "Work" } } });
      expect((r.structuredContent as Structured).values.default_vault).toBe("Work");
      expect(fake.tenants.tenants.get("tenant-1")?.defaultVaultId).toBe("vault-2");
    });

    it("update_settings rejects out-of-range values without saving", async () => {
      const client = await connect(fake.deps);
      const r = await client.callTool({ name: "update_settings", arguments: { set: { refresh_seconds: 1 } } });
      expect(r.isError).toBe(true);
      expect((r.structuredContent as Structured).code).toBe("INVALID_ARGUMENT");
      expect(fake.tenants.settings.get("tenant-1")).toBeUndefined();
    });

    it("omits the default-vault group when the tenant has no vaults", () => {
      const result = settingsReadResult(DEFAULT_SETTINGS, [], null);
      expect(result.schema.properties.default_vault).toBeUndefined();
      expect(result.layout).toHaveLength(1);
      expect(parseSettingsUpdate({ default_vault: "Main" }, [])).toEqual({ error: "no vault named Main" });
    });
  });
});
