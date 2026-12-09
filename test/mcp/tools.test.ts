import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildServer, SERVER_INFO } from "../../src/mcp/server.js";
import { resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { resetEntitlementsCache } from "../../src/mcp/tools.js";
import { monthKey } from "../../src/mcp/entitlements.js";
import { chunkMatch, createFakeDeps, FakeDestinationExists, type FakeDeps } from "./fakes.js";
import type { AuthContext } from "../../src/core/types.js";
import { TENANT_IDS } from "../../lib/tenants.js";
import { INLINE_ATTACHMENT_MAX_BYTES, LAMBDA_PAYLOAD_MAX_BYTES, MAX_ZIP_BYTES } from "../../src/jobs/limits.js";

const ctx: AuthContext = { tenantId: "tenant-1", subject: "matt@example.com", scopes: ["mcp"], clientId: "test-client" };

const SEED = {
  "Projects/Roadmap.md": [
    "---",
    "title: Roadmap",
    "tags: [planning]",
    "---",
    "# Roadmap",
    "",
    "See [[Projects/Milestones]] for details.",
    "",
    "## Overview",
    "High level plan lives here.",
    "",
    "## Milestones",
    "First milestone text.",
    "",
  ].join("\n"),
  "Projects/Milestones.md": [
    "---",
    "title: Milestones",
    "---",
    "# Milestones",
    "",
    "Linked from Roadmap. This note discusses swarm performance improvements",
    "made during development, focusing on scaling swarm performance under load.",
    "",
  ].join("\n"),
  "Journal/2026-09-01.md": ["# Daily Note", "", "Just a plain note referencing [[Projects/Roadmap]].", ""].join("\n"),
};

async function connectedClient(deps: FakeDeps["deps"]) {
  const server = buildServer(ctx, deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return { client, server };
}

function firstText(result: { content: Array<{ type: string; text?: string }> }): string {
  const block = result.content.find((c) => c.type === "text");
  return block?.text ?? "";
}

describe("mcp tools", () => {
  let fake: FakeDeps;

  beforeEach(() => {
    resetVaultViewCache();
    fake = createFakeDeps(SEED, [
      {
        id: "1",
        score: 0.91,
        metadata: {
          path: "Projects/Milestones.md",
          headingPath: "Milestones",
          tags: [],
          excerpt: "swarm performance improvements",
        },
      },
    ]);
  });

  afterEach(() => {
    resetVaultViewCache();
  });

  it("buildServer uses the expected server info", async () => {
    expect(SERVER_INFO).toEqual({ name: "obsidian-vault", version: "0.1.0" });
  });

  it("list_directory lists root folders with no notes at the root", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "list_directory", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      folders: ["Journal", "Projects"],
      notes: [],
    });
    const text = firstText(result);
    expect(text).toContain("- Journal/");
    expect(text).toContain("- Projects/");
  });

  it("list_directory text lists the notes in a folder (I9)", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "list_directory", arguments: { path: "Projects" } });
    const text = firstText(result);
    expect(text).toContain("Projects/Roadmap.md");
    expect(text).toContain("Projects/Milestones.md");
  });

  it("read_note extracts just the requested heading's section", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "read_note",
      arguments: { path: "Projects/Roadmap.md", heading: "Overview" },
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { content: string; path: string; etag: string };
    expect(structured.path).toBe("Projects/Roadmap.md");
    expect(structured.content).toContain("High level plan lives here.");
    expect(structured.content).not.toContain("First milestone text.");
    expect(typeof structured.etag).toBe("string");
    // Text-only clients get the section itself, after a one-line header.
    const text = firstText(result);
    const [header, ...rest] = text.split("\n");
    expect(header).toContain("Projects/Roadmap.md");
    expect(header).toContain(structured.etag);
    expect(rest.join("\n")).toContain("High level plan lives here.");
    expect(text).not.toContain("First milestone text.");
  });

  it("read_note text carries the full note body and frontmatter (I9)", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    const text = firstText(result);
    expect(text.split("\n")[0]).toContain('"title":"Roadmap"');
    expect(text).toContain("See [[Projects/Milestones]] for details.");
    expect(text).toContain("First milestone text.");
  });

  it("read_note text ends with Links, Tags and Headings sections for text-only clients", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    const text = firstText(result);
    const footer = text.slice(text.lastIndexOf("Links:"));
    expect(footer).toContain("Links:\n- Projects/Milestones -> Projects/Milestones.md");
    expect(footer).toContain("\nTags: #planning");
    expect(footer).toContain("\nHeadings: Roadmap | Overview | Milestones");
  });

  it("read_note marks unresolved links and lists links even for a heading section", async () => {
    await fake.vault.write("Journal/Loose.md", "# Loose\n\n## Part\nSee [[Nowhere]] and [[Projects/Roadmap#Overview]].\n");
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Journal/Loose.md", heading: "Part" } });
    const text = firstText(result);
    expect(text).toContain("- Nowhere -> (unresolved)");
    expect(text).toContain("- Projects/Roadmap#Overview -> Projects/Roadmap.md");
    expect(text).toContain("Tags: (none)");
  });

  it("read_note reports an error for an unknown heading", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "read_note",
      arguments: { path: "Projects/Roadmap.md", heading: "Nope" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("heading not found");
    expect(result.structuredContent).toMatchObject({
      code: "HEADING_NOT_FOUND",
      path: "Projects/Roadmap.md",
      heading: "Nope",
      availableHeadings: ["Roadmap", "Overview", "Milestones"],
    });
  });

  it("read_note reports NOT_FOUND for a path that doesn't exist", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Nope.md" } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toBe("NOT_FOUND: note not found: Projects/Nope.md");
    expect(result.structuredContent).toEqual({
      code: "NOT_FOUND",
      message: "note not found: Projects/Nope.md",
      path: "Projects/Nope.md",
    });
  });

  it("read_note fills in link.resolved against the graph", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    const structured = result.structuredContent as { links: Array<{ target: string; resolved: string | null }> };
    const link = structured.links.find((l) => l.target === "Projects/Milestones");
    expect(link?.resolved).toBe("Projects/Milestones.md");
  });

  it("read_note surfaces a bad path as an isError result", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "../escape.md" } });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toMatch(/traverse|relative|path/i);
    expect(result.structuredContent).toMatchObject({ code: "INVALID_PATH", path: "../escape.md" });
  });

  it("write_note with a stale if_match returns an isError result mentioning currentEtag", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "write_note",
      arguments: { path: "Projects/Roadmap.md", content: "new content", if_match: "totally-wrong-etag" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("currentEtag");
    expect(firstText(result)).toContain("stale if_match");
    expect(firstText(result).startsWith("ETAG_CONFLICT: ")).toBe(true);
    const existing = await fake.vault.read("Projects/Roadmap.md");
    expect(result.structuredContent).toMatchObject({
      code: "ETAG_CONFLICT",
      path: "Projects/Roadmap.md",
      currentEtag: existing?.etag,
    });
  });

  it("write_note succeeds and returns a fresh etag plus the queued-index object", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "write_note",
      arguments: { path: "Projects/New.md", content: "# New\n\nHello." },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      index: {
        status: "queued",
        expectedWithinSeconds: 60,
        affects: ["search_text", "semantic_search", "get_backlinks", "get_outgoing_links", "get_related_notes", "list_notes", "list_tasks"],
      },
    });
    expect(await fake.vault.exists("Projects/New.md")).toBe(true);
    expect(firstText(result)).toMatch(
      /^Wrote Projects\/New\.md \(etag [0-9a-f]+\)\. Search and link tools reflect this change within about a minute; call get_index_status with this etag to confirm\.$/,
    );
  });

  it("write_note rejects a path that does not end in .md", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "write_note",
      arguments: { path: "Projects/New.txt", content: "hi" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain(".md");
    expect(result.structuredContent).toEqual({
      code: "INVALID_ARGUMENT",
      message: "path must end in .md",
      path: "Projects/New.txt",
    });
  });

  it('search_text(\'"swarm performance"\') confirms the phrase and excerpts around it', async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "search_text",
      arguments: { query: '"swarm performance"' },
    });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { results: Array<{ path: string; excerpt: string; heading: string | null }> };
    expect(structured.results.length).toBeGreaterThan(0);
    const hit = structured.results.find((r) => r.path === "Projects/Milestones.md");
    expect(hit).toBeDefined();
    expect(hit?.heading).toBeNull();
    expect(hit?.excerpt.toLowerCase()).toContain("swarm performance");
    const text = firstText(result);
    expect(text).toMatch(/^\d\.\d{3} {2}Projects\/Milestones\.md — .*swarm performance/im);
  });

  it("get_backlinks reports notes that link to the given path", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_backlinks", arguments: { path: "Projects/Milestones.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      path: "Projects/Milestones.md",
      backlinks: ["Projects/Roadmap.md"],
    });
    expect(firstText(result)).toBe("Backlinks to Projects/Milestones.md (1):\nProjects/Roadmap.md");
  });

  it("get_backlinks says so when nothing links to the note", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_backlinks", arguments: { path: "Journal/2026-09-01.md" } });
    expect(result.content).toEqual([{ type: "text", text: "No backlinks to Journal/2026-09-01.md." }]);
  });

  it("get_outgoing_links splits resolved and unresolved targets", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_outgoing_links", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      resolved: ["Projects/Milestones.md"],
      unresolved: [],
    });
    const text = firstText(result);
    expect(text).toContain("Resolved:\n- Projects/Milestones.md");
    expect(text).toContain("Unresolved:\n(none)");
  });

  it("move_note reports paths whose backlinks pointed at the old path", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "move_note",
      arguments: { from: "Projects/Roadmap.md", to: "Projects/Roadmap2.md" },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      from: "Projects/Roadmap.md",
      to: "Projects/Roadmap2.md",
      url: expect.stringMatching(/\/app\/v\/vault-1\/note\/Projects\/Roadmap2\.md$/),
      brokenLinksIn: ["Journal/2026-09-01.md"],
      index: {
        status: "queued",
        expectedWithinSeconds: 60,
        affects: ["search_text", "semantic_search", "get_backlinks", "get_outgoing_links", "get_related_notes", "list_notes", "list_tasks"],
      },
    });
    expect(firstText(result)).toBe(
      "Moved Projects/Roadmap.md to Projects/Roadmap2.md.\nNotes that linked to the old path (check their links):\n- Journal/2026-09-01.md\nSearch and link tools reflect this change within about a minute; call get_index_status to confirm.",
    );
    expect(await fake.vault.exists("Projects/Roadmap2.md")).toBe(true);
  });

  it("move_note reports DESTINATION_EXISTS when the target path is already taken", async () => {
    fake.vault.errorOnPath = { path: "Journal/2026-09-01.md", error: new FakeDestinationExists("Journal/2026-09-01.md") };
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "move_note",
      arguments: { from: "Projects/Roadmap.md", to: "Journal/2026-09-01.md" },
    });
    expect(result.isError).toBe(true);
    expect(firstText(result)).toContain("already exists");
    expect(result.structuredContent).toEqual({
      code: "DESTINATION_EXISTS",
      message: "destination already exists: Journal/2026-09-01.md",
      from: "Projects/Roadmap.md",
      to: "Journal/2026-09-01.md",
    });
  });

  it("delete_note removes the note and returns the queued-index object", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "delete_note", arguments: { path: "Journal/2026-09-01.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([
      { type: "text", text: "Deleted Journal/2026-09-01.md. Search and link tools reflect this change within about a minute; call get_index_status to confirm." },
    ]);
    expect(result.structuredContent).toMatchObject({
      deleted: true,
      index: {
        status: "queued",
        expectedWithinSeconds: 60,
        affects: ["search_text", "semantic_search", "get_backlinks", "get_outgoing_links", "get_related_notes", "list_notes", "list_tasks"],
      },
    });
    expect(await fake.vault.exists("Journal/2026-09-01.md")).toBe(false);
  });

  it("semantic_search maps vector matches to citations with heading derived from headingPath", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "semantic_search", arguments: { query: "swarm performance" } });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { results: Array<{ path: string; heading: string | null }> };
    expect(structured.results[0]).toMatchObject({ path: "Projects/Milestones.md", heading: null });
    expect(firstText(result)).toContain("0.910  Projects/Milestones.md — swarm performance improvements");
  });

  it("get_related_notes ranks by link/tag/semantic signals", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_related_notes", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { results: Array<{ path: string }> };
    expect(structured.results.map((r) => r.path)).toContain("Projects/Milestones.md");
    expect(firstText(result)).toMatch(/^\d\.\d{3} {2}Projects\/Milestones\.md — /m);
  });

  it("open_vault_viewer returns the path in structuredContent", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "open_vault_viewer", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ path: "Projects/Roadmap.md", vault: "vault-1" });
    // Text only: hosts reject resource_link blocks; rendering is driven by the tool's _meta.ui.
    expect(result.content).toEqual([{ type: "text", text: "Opening vault viewer at Projects/Roadmap.md." }]);
  });

  it("open_vault_viewer accepts the ChatGPT file entrypoint shape { file: { name, resourceUri } } (I10)", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({
      name: "open_vault_viewer",
      arguments: { file: { name: "Notes.md", resourceUri: "file://attachments/abc123" } },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ path: null, vault: "vault-1" });
    expect(firstText(result)).toBe("Opening vault viewer for file Notes.md.");

    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === "open_vault_viewer")?.inputSchema as {
      properties: Record<string, { type?: string; properties?: Record<string, unknown>; required?: string[] }>;
    };
    expect(schema.properties.file?.type).toBe("object");
    expect(Object.keys(schema.properties.file?.properties ?? {}).sort()).toEqual(["name", "resourceUri"]);
    expect(schema.properties.file?.required?.sort()).toEqual(["name", "resourceUri"]);
  });

  it("open_vault_viewer rejects a bare-string file argument", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "open_vault_viewer", arguments: { file: "Notes.md" } }).catch((e: Error) => ({
      isError: true,
      content: [{ type: "text", text: e.message }],
    }));
    expect(result.isError).toBe(true);
  });

  it("read_note works on a note with malformed frontmatter (I1)", async () => {
    await fake.vault.write("Projects/Broken.md", "---\ntitle: Foo: Bar\n---\nswarm performance notes in a broken note");
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Broken.md" } });
    expect(result.isError).toBeFalsy();
    expect(firstText(result)).toContain("swarm performance notes in a broken note");
  });

  it("open_vault_viewer defaults path to null", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "open_vault_viewer", arguments: {} });
    expect(result.structuredContent).toEqual({ path: null, vault: "vault-1" });
  });

  it("tools/list includes open_vault_viewer with both MCP Apps resourceUri keys plus the ChatGPT tool-side keys", async () => {
    const { client } = await connectedClient(fake.deps);
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "open_vault_viewer");
    expect(tool).toBeDefined();
    expect(tool?._meta).toEqual({
      ui: { resourceUri: "ui://obsidian-vault/viewer" },
      "ui/resourceUri": "ui://obsidian-vault/viewer",
      "openai/ui": {
        entrypoints: [{ type: "global" }, { type: "thread" }, { type: "file", extensions: [".md"] }],
      },
      "openai/outputTemplate": "ui://obsidian-vault/viewer",
      "openai/widgetAccessible": true,
      "openai/toolInvocation": { invoking: "Opening vault viewer…", invoked: "Vault viewer ready." },
    });
    // Claude logs a warning and ignores csp/permissions/domain declared on the
    // tool — they belong on the resource. `ui` must carry only `resourceUri`.
    expect(Object.keys(tool?._meta?.ui as object)).toEqual(["resourceUri"]);
  });

  it("tools/list includes all thirty-seven tools", async () => {
    const { client } = await connectedClient(fake.deps);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual(
      [
        "append_note",
        "begin_attachment_upload",
        "complete_task",
        "create_vault",
        "delete_attachment",
        "delete_note",
        "edit_note",
        "export_begin",
        "get_attachment_url",
        "get_backlinks",
        "get_index_status",
        "get_job_status",
        "get_note_version",
        "get_outgoing_links",
        "get_related_notes",
        "get_settings",
        "get_usage",
        "import_begin",
        "import_commit",
        "list_attachments",
        "list_clients",
        "list_directory",
        "list_jobs",
        "list_notes",
        "list_tags",
        "list_tasks",
        "list_vaults",
        "move_note",
        "open_vault_viewer",
        "read_attachment",
        "read_note",
        "search_mentions",
        "search_text",
        "semantic_search",
        "update_settings",
        "write_attachment",
        "write_note",
      ].sort(),
    );
  });

  it("initialize advertises the MCP Apps and openai/ui extensions", async () => {
    const { client } = await connectedClient(fake.deps);
    const caps = client.getServerCapabilities() as { extensions?: Record<string, unknown> } | undefined;
    expect(caps?.extensions?.["io.modelcontextprotocol/ui"]).toEqual({ mimeTypes: ["text/html;profile=mcp-app"] });
    expect(caps?.extensions?.["openai/ui"]).toEqual({});
  });

  it("resources/list shows the viewer with the mcp-app mime type and openai/ui display modes", async () => {
    const { client } = await connectedClient(fake.deps);
    const { resources } = await client.listResources();
    const viewer = resources.find((r) => r.uri === "ui://obsidian-vault/viewer");
    expect(viewer?.mimeType).toBe("text/html;profile=mcp-app");
    expect(viewer?._meta).toMatchObject({
      "openai/ui": { availableDisplayModes: ["inline", "fullscreen"], preferredDisplayMode: "fullscreen" },
    });
  });

  it("resources/read of the viewer resource returns the mcp-app mime type", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.readResource({ uri: "ui://obsidian-vault/viewer" });
    expect(result.contents).toHaveLength(1);
    const content = result.contents[0];
    expect(content?.mimeType).toBe("text/html;profile=mcp-app");
    expect(content && "text" in content ? typeof content.text : undefined).toBe("string");
  });

  it("resources/read of the viewer resource carries Claude's hashed ui.domain plus ChatGPT's widgetCSP/widgetPrefersBorder", async () => {
    const previousPublicHost = process.env.PUBLIC_HOST;
    process.env.PUBLIC_HOST = "vault.martzmakes.com";
    try {
      const { client } = await connectedClient(fake.deps);
      const result = await client.readResource({ uri: "ui://obsidian-vault/viewer" });
      const content = result.contents[0] as { _meta?: Record<string, unknown> } | undefined;
      const meta = content?._meta as
        | {
            ui?: {
              domain?: string;
              permissions?: Record<string, unknown>;
              csp?: { connectDomains?: string[]; resourceDomains?: string[] };
            };
            "openai/widgetCSP"?: { connect_domains?: string[]; resource_domains?: string[] };
            "openai/widgetPrefersBorder"?: boolean;
          }
        | undefined;

      // Claude strictly validates this as the bare (no-scheme) hashed sandbox
      // hostname derived from the MCP endpoint URL; a public https URL
      // instead makes Claude silently decline to render (checklist §3).
      expect(meta?.ui?.domain).toBe("b766922e537ceead6b7ae840020525a0.claudemcpcontent.com");
      expect(meta?.ui?.permissions).toEqual({});
      expect(meta?.ui?.csp).toEqual({
        connectDomains: ["https://vault.martzmakes.com", "https://b766922e537ceead6b7ae840020525a0.claudemcpcontent.com"],
        resourceDomains: ["https://vault.martzmakes.com"],
      });
      expect(meta?.["openai/widgetCSP"]).toEqual({
        connect_domains: ["https://vault.martzmakes.com"],
        resource_domains: ["https://vault.martzmakes.com"],
      });
      expect(meta?.["openai/widgetPrefersBorder"]).toBe(true);
    } finally {
      if (previousPublicHost === undefined) delete process.env.PUBLIC_HOST;
      else process.env.PUBLIC_HOST = previousPublicHost;
    }
  });

  it("AccessDenied errors from the vault surface as an ACCESS_DENIED isError result mentioning AccessDenied", async () => {
    fake.vault.denyPath = "Projects/Roadmap.md";
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBe(true);
    expect(firstText(result).startsWith("ACCESS_DENIED: ")).toBe(true);
    expect(firstText(result)).toContain("AccessDenied");
    expect(result.structuredContent).toMatchObject({ code: "ACCESS_DENIED", path: "Projects/Roadmap.md" });
  });

  it("an index load failure surfaces as INDEX_UNAVAILABLE", async () => {
    fake.index.failLoad = new Error("graph.json.gz: connection reset");
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_backlinks", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBe(true);
    expect(firstText(result).startsWith("INDEX_UNAVAILABLE: ")).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "INDEX_UNAVAILABLE" });
  });

  it("an unexpected S3 failure surfaces as UPSTREAM_ERROR with service s3 and the AWS error name", async () => {
    fake.vault.errorOnPath = {
      path: "Projects/Roadmap.md",
      error: Object.assign(new Error("internal error"), { name: "InternalError" }),
    };
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "UPSTREAM_ERROR",
      message: "InternalError",
      service: "s3",
    });
  });

  it("an unexpected S3 Vectors failure surfaces as UPSTREAM_ERROR with service s3vectors", async () => {
    fake.vectors.failNext = Object.assign(new Error("throttled"), { name: "ThrottlingException" });
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "semantic_search", arguments: { query: "swarm performance" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "UPSTREAM_ERROR",
      message: "ThrottlingException",
      service: "s3vectors",
    });
  });

  it("an unexpected Bedrock embedding failure surfaces as UPSTREAM_ERROR with service bedrock", async () => {
    fake.deps.embed = async () => {
      throw Object.assign(new Error("model unavailable"), { name: "ModelNotReadyException" });
    };
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "semantic_search", arguments: { query: "swarm performance" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "UPSTREAM_ERROR",
      message: "ModelNotReadyException",
      service: "bedrock",
    });
  });
});

describe("mcp tools: ambiguous links", () => {
  const SEED2 = {
    "Projects/Walnut Coffee Table.md": [
      "# Walnut Coffee Table",
      "",
      "Top coat with [[Finishing#Wipe-on Poly]]; schedule in [[Finishing]].",
      "",
    ].join("\n"),
    "Projects/Finishing.md": ["# Finishing", "", "## Schedule", "Finish after glue-up.", ""].join("\n"),
    "Resources/Finishing.md": [
      "# Finishing",
      "",
      "## Oils",
      "Danish oil soaks in.",
      "",
      "## Wipe-on Poly",
      "Three thin coats, 320 grit between.",
      "",
    ].join("\n"),
    "Resources/Glue.md": ["# Glue", "", "## Titebond", "Titebond III for outdoor work.", ""].join("\n"),
    "Resources/Sanding.md": ["# Sanding", "", "## Grits", "80, 120, 180, 220.", ""].join("\n"),
  };

  const match = (id: string, score: number, path: string, headingPath: string, excerpt: string) => ({
    id,
    score,
    metadata: { path, headingPath, tags: [], excerpt },
  });

  const MATCHES = [
    match("1", 0.9, "Resources/Finishing.md", "Finishing > Wipe-on Poly", "Three thin coats"),
    match("2", 0.8, "Projects/Finishing.md", "Finishing > Schedule", "Finish after glue-up."),
    match("3", 0.7, "Resources/Glue.md", "Glue > Titebond", "Titebond III"),
    match("4", 0.6, "Resources/Sanding.md", "Sanding > Grits", "80, 120"),
    match("5", 0.5, "Projects/Walnut Coffee Table.md", "Walnut Coffee Table", "Top coat with"),
  ];

  let fake: FakeDeps;
  beforeEach(() => {
    resetVaultViewCache();
    fake = createFakeDeps(SEED2, MATCHES);
  });
  afterEach(() => resetVaultViewCache());

  it("read_note resolves [[Finishing#Wipe-on Poly]] to the note that has the heading, and bare [[Finishing]] to the same folder", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: "Projects/Walnut Coffee Table.md" } });
    const structured = result.structuredContent as { links: Array<{ target: string; heading: string | null; resolved: string | null }> };
    expect(structured.links).toEqual([
      expect.objectContaining({ target: "Finishing", heading: "Wipe-on Poly", resolved: "Resources/Finishing.md" }),
      expect.objectContaining({ target: "Finishing", heading: null, resolved: "Projects/Finishing.md" }),
    ]);
    const text = firstText(result);
    expect(text).toContain("- Finishing#Wipe-on Poly -> Resources/Finishing.md");
    expect(text).toContain("- Finishing -> Projects/Finishing.md");
  });

});

// ---------------------------------------------------------------------------
// Indexing visibility (agent feedback 2026-10-02, item 2): a client that just
// saved a note needs to tell "saved" from "searchable". The etag write_note
// returns is the operation id; get_index_status compares it with what the
// indexer last recorded, and the link tools say when a note is not indexed
// yet instead of silently returning empty lists.
// ---------------------------------------------------------------------------
describe("mcp tools: index status", () => {
  let fake: FakeDeps;

  beforeEach(() => {
    resetVaultViewCache();
    fake = createFakeDeps(SEED);
  });

  it("get_index_status reports an indexed note whose index etag matches the vault", async () => {
    const { client } = await connectedClient(fake.deps);
    const current = await fake.vault.read("Projects/Roadmap.md");
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      path: "Projects/Roadmap.md",
      status: "indexed",
      currentEtag: current?.etag,
      indexedEtag: current?.etag,
      indexedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(firstText(result)).toBe(
      "Projects/Roadmap.md is indexed (etag " + current?.etag + ", indexed at 2026-01-01T00:00:00.000Z). Search and link tools reflect this version.",
    );
  });

  it("get_index_status reports pending after a write the indexer has not processed", async () => {
    const { client } = await connectedClient(fake.deps);
    const before = await fake.vault.read("Projects/Roadmap.md");
    const write = await client.callTool({
      name: "write_note",
      arguments: { path: "Projects/Roadmap.md", content: "# Roadmap\n\nRewritten." },
    });
    const { etag } = write.structuredContent as { etag: string };
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "Projects/Roadmap.md", etag } });
    expect(result.structuredContent).toEqual({
      path: "Projects/Roadmap.md",
      status: "pending",
      currentEtag: etag,
      indexedEtag: before?.etag,
      indexedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(firstText(result)).toBe(
      `Projects/Roadmap.md is saved (etag ${etag}) but not indexed yet; the index still has etag ${before?.etag}. Search and link tools catch up within about a minute; call get_index_status again to confirm.`,
    );
  });

  it("get_index_status reports pending for a brand-new note the index has never seen", async () => {
    const { client } = await connectedClient(fake.deps);
    const write = await client.callTool({ name: "write_note", arguments: { path: "Projects/Fresh.md", content: "# Fresh" } });
    const { etag } = write.structuredContent as { etag: string };
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "Projects/Fresh.md" } });
    expect(result.structuredContent).toEqual({
      path: "Projects/Fresh.md",
      status: "pending",
      currentEtag: etag,
      indexedEtag: null,
      indexedAt: null,
    });
    expect(firstText(result)).toBe(
      `Projects/Fresh.md is saved (etag ${etag}) but not indexed yet; the index has no entry for it. Search and link tools catch up within about a minute; call get_index_status again to confirm.`,
    );
  });

  it("get_index_status reports pending for a deleted note whose index entry remains", async () => {
    const { client } = await connectedClient(fake.deps);
    const before = await fake.vault.read("Journal/2026-09-01.md");
    await client.callTool({ name: "delete_note", arguments: { path: "Journal/2026-09-01.md" } });
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "Journal/2026-09-01.md" } });
    expect(result.structuredContent).toEqual({
      path: "Journal/2026-09-01.md",
      status: "pending",
      currentEtag: null,
      indexedEtag: before?.etag,
      indexedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(firstText(result)).toBe(
      "Journal/2026-09-01.md is deleted but still indexed (etag " + before?.etag + "); search and link tools stop returning it within about a minute.",
    );
  });

  it("get_index_status reports absent for a path neither the vault nor the index knows", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "Nowhere/Nothing.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      path: "Nowhere/Nothing.md",
      status: "absent",
      currentEtag: null,
      indexedEtag: null,
      indexedAt: null,
    });
    expect(firstText(result)).toBe("Nowhere/Nothing.md is not in the vault and not in the index.");
  });

  it("get_index_status reports superseded when the given etag is no longer the current version", async () => {
    const { client } = await connectedClient(fake.deps);
    const first = await client.callTool({ name: "write_note", arguments: { path: "Projects/Roadmap.md", content: "v1" } });
    const second = await client.callTool({ name: "write_note", arguments: { path: "Projects/Roadmap.md", content: "v2" } });
    const firstEtag = (first.structuredContent as { etag: string }).etag;
    const secondEtag = (second.structuredContent as { etag: string }).etag;
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "Projects/Roadmap.md", etag: firstEtag } });
    expect(result.structuredContent).toMatchObject({ status: "superseded", currentEtag: secondEtag });
    expect(firstText(result)).toBe(
      `Projects/Roadmap.md has been written again since etag ${firstEtag}; the current version is ${secondEtag}. Call get_index_status with the current etag to track it.`,
    );
  });

  it("get_index_status rejects an invalid path with INVALID_PATH", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_index_status", arguments: { path: "../etc/passwd" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "INVALID_PATH" });
  });

  it("write, delete and move results name get_index_status as the way to confirm indexing", async () => {
    const { client } = await connectedClient(fake.deps);
    const write = await client.callTool({ name: "write_note", arguments: { path: "Projects/New.md", content: "# New" } });
    expect(write.structuredContent).toMatchObject({ index: { status: "queued", checkWith: "get_index_status" } });
    expect(firstText(write)).toMatch(/get_index_status/);
    const move = await client.callTool({ name: "move_note", arguments: { from: "Projects/New.md", to: "Projects/Newer.md" } });
    expect(move.structuredContent).toMatchObject({ index: { status: "queued", checkWith: "get_index_status" } });
    const del = await client.callTool({ name: "delete_note", arguments: { path: "Projects/Newer.md" } });
    expect(del.structuredContent).toMatchObject({ index: { status: "queued", checkWith: "get_index_status" } });
  });

  it("get_outgoing_links resolves a not-yet-indexed note live and says the index is pending", async () => {
    const { client } = await connectedClient(fake.deps);
    await client.callTool({
      name: "write_note",
      arguments: { path: "Projects/Draft.md", content: "# Draft\n\nSee [[Milestones]] and [[Missing Note]]." },
    });
    const result = await client.callTool({ name: "get_outgoing_links", arguments: { path: "Projects/Draft.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      resolved: ["Projects/Milestones.md"],
      unresolved: ["Missing Note"],
      index: { status: "pending", source: "live" },
    });
    expect(firstText(result)).toContain(
      "Projects/Draft.md is not indexed yet; links were resolved from the note's current content.",
    );
  });

  it("get_outgoing_links reports the index as the source for an indexed note", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_outgoing_links", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.structuredContent).toMatchObject({ index: { status: "indexed", source: "index" } });
  });

  it("get_outgoing_links returns NOT_FOUND for a note that does not exist", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_outgoing_links", arguments: { path: "Nowhere/Nothing.md" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "NOT_FOUND",
      message: "note not found: Nowhere/Nothing.md",
      path: "Nowhere/Nothing.md",
    });
  });

  it("get_backlinks says when the target exists but is not indexed yet", async () => {
    const { client } = await connectedClient(fake.deps);
    await client.callTool({ name: "write_note", arguments: { path: "Projects/Draft.md", content: "# Draft" } });
    const result = await client.callTool({ name: "get_backlinks", arguments: { path: "Projects/Draft.md" } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      path: "Projects/Draft.md",
      backlinks: [],
      index: { status: "pending" },
    });
    expect(firstText(result)).toBe(
      "Projects/Draft.md is not indexed yet; backlinks appear once indexing completes (within about a minute). Call get_index_status to confirm.",
    );
  });

  it("get_backlinks marks an indexed target and an absent one", async () => {
    const { client } = await connectedClient(fake.deps);
    const indexed = await client.callTool({ name: "get_backlinks", arguments: { path: "Projects/Milestones.md" } });
    expect(indexed.structuredContent).toMatchObject({ index: { status: "indexed" } });
    const absent = await client.callTool({ name: "get_backlinks", arguments: { path: "Nowhere/Nothing.md" } });
    expect(absent.isError).toBeFalsy();
    expect(absent.structuredContent).toEqual({ path: "Nowhere/Nothing.md", backlinks: [], index: { status: "absent" } });
    expect(firstText(absent)).toBe("No backlinks to Nowhere/Nothing.md (the note does not exist).");
  });
});

// ---------------------------------------------------------------------------
// Agent feedback 2026-10-02, item 1: a bare-basename link to a note in the
// same folder must resolve there in read_note, get_outgoing_links AND
// get_backlinks, even when another folder holds a note with the same name.
// ---------------------------------------------------------------------------
describe("mcp tools: same-folder basename resolution across tools", () => {
  const QUICK_REF = "Projects/Dice Tower Build - Quick Reference.md";
  const SAME_FOLDER = "Projects/Dice Tower Build - Cut List.md";
  const OTHER_FOLDER = "Archive/Dice Tower Build - Cut List.md";
  const SEED_SAME_FOLDER = {
    [QUICK_REF]: "# Quick Reference\n\nTasks live in [[Dice Tower Build - Cut List]].\n",
    [SAME_FOLDER]: "# Prototype Task Breakdown\n\nThe real one.\n",
    [OTHER_FOLDER]: "# Prototype Task Breakdown\n\nAn archived copy.\n",
  };
  let fake: FakeDeps;

  beforeEach(() => {
    resetVaultViewCache();
    fake = createFakeDeps(SEED_SAME_FOLDER);
  });

  it("read_note resolves the link to the same-folder note", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "read_note", arguments: { path: QUICK_REF } });
    const { links } = result.structuredContent as { links: Array<{ target: string; resolved: string | null }> };
    expect(links).toEqual([
      { target: "Dice Tower Build - Cut List", heading: null, alias: null, embed: false, resolved: SAME_FOLDER },
    ]);
  });

  it("get_outgoing_links lists the same-folder note as resolved", async () => {
    const { client } = await connectedClient(fake.deps);
    const result = await client.callTool({ name: "get_outgoing_links", arguments: { path: QUICK_REF } });
    expect(result.structuredContent).toMatchObject({ resolved: [SAME_FOLDER], unresolved: [] });
  });

  it("get_backlinks credits the same-folder note, not the archived namesake", async () => {
    const { client } = await connectedClient(fake.deps);
    const same = await client.callTool({ name: "get_backlinks", arguments: { path: SAME_FOLDER } });
    expect(same.structuredContent).toMatchObject({ backlinks: [QUICK_REF] });
    const other = await client.callTool({ name: "get_backlinks", arguments: { path: OTHER_FOLDER } });
    expect(other.structuredContent).toMatchObject({ backlinks: [] });
  });
});

// ---------------------------------------------------------------------------
// Metering (docs/pricing.md rules 1-4). The fake tenant store
// seeds tenant-1 as pro + unmetered so every other test above is unaffected;
// these tests flip it to a metered plan.
// ---------------------------------------------------------------------------
describe("mcp tools: entitlements and metering", () => {
  const NOW = new Date("2026-10-15T12:00:30.000Z");
  const MONTH = "2026-10";
  const FIRST_PARTY = "https://vault.martzmakes.com/app/oauth-client.json";
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.martzmakes.com";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED, [chunkMatch("Projects/Milestones.md", SEED["Projects/Milestones.md"], "Milestones", 0.9)], { now: () => NOW });
  });

  async function client(overrides: Partial<AuthContext> = {}) {
    const server = buildServer({ ...ctx, ...overrides }, fake.deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "test-client", version: "1.0.0" });
    await Promise.all([c.connect(clientTransport), server.connect(serverTransport)]);
    return c;
  }

  it("counts operations and semantic searches for a metered tenant", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "pro", unmetered: false });
    const c = await client();
    await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    await c.callTool({ name: "semantic_search", arguments: { query: "milestones" } });
    expect(await fake.tenants.getUsage("tenant-1", MONTH)).toEqual({ agentOperations: 2, semanticSearches: 1, egressBytes: 0 });
  });

  it("first-party: skips operation counting and the operations quota, but still counts the remaining kinds, and still rate-limits at 4x", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.tenants.setUsage("tenant-1", MONTH, { agentOperations: 500 });
    const c = await client({ clientId: FIRST_PARTY });

    const write = await c.callTool({ name: "write_note", arguments: { path: "Projects/Human.md", content: "# Human" } });
    expect(write.isError).toBeFalsy();
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).agentOperations).toBe(500);

    const search = await c.callTool({ name: "semantic_search", arguments: { query: "milestones" } });
    expect(search.isError).toBeFalsy();
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).semanticSearches).toBe(1);
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).agentOperations).toBe(500);
  });

  it("first-party: 4x the plan's rate limit (240/min), the 240th succeeds and the 241st is RATE_LIMITED", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    const c = await client({ clientId: FIRST_PARTY });
    for (let i = 0; i < 240; i++) {
      const r = await c.callTool({ name: "list_directory", arguments: { path: "" } });
      expect(r.isError).toBeFalsy();
    }
    const limited = await c.callTool({ name: "list_directory", arguments: { path: "" } });
    expect(limited.isError).toBe(true);
    expect(limited.structuredContent).toMatchObject({ code: "RATE_LIMITED", limit: 240 });
  });

  it("first-party: get_usage reports firstParty and the 4x rate limit this client actually gets", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    const c = await client({ clientId: FIRST_PARTY });
    const result = await c.callTool({ name: "get_usage", arguments: {} });
    expect(result.structuredContent).toMatchObject({ firstParty: true, rateLimits: { operationsPerMinute: 240 } });
    expect(firstText(result)).toContain("Rate limit: 240 operations per minute");
  });

  it("first-party: the semantic-search quota still applies (free, 200 used)", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.tenants.setUsage("tenant-1", MONTH, { semanticSearches: 200 });
    const c = await client({ clientId: FIRST_PARTY });
    const result = await c.callTool({ name: "semantic_search", arguments: { query: "milestones" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "semanticSearches", used: 200, limit: 200 });
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).semanticSearches).toBe(200);
  });

  it("refuses writes once agent operations are exhausted and trickles one read a minute", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.tenants.setUsage("tenant-1", MONTH, { agentOperations: 500 });
    const c = await client();
    const write = await c.callTool({ name: "write_note", arguments: { path: "Projects/Agent.md", content: "# Agent" } });
    expect(write.isError).toBe(true);
    expect(write.structuredContent).toMatchObject({
      code: "QUOTA_EXCEEDED", quota: "agentOperations", used: 500, limit: 500, plan: "free", resetsAt: "2026-11-01T00:00:00.000Z",
    });
    expect(await fake.vault.exists("Projects/Agent.md")).toBe(false);
    const read1 = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(read1.isError).toBeFalsy();
    const read2 = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(read2.isError).toBe(true);
    expect(firstText(read2)).toContain("one per minute");
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).agentOperations).toBe(500);
  });

  it("rate-limits the 61st operation in a minute per client", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "pro", unmetered: false });
    const c = await client();
    for (let i = 0; i < 60; i++) {
      const r = await c.callTool({ name: "list_directory", arguments: { path: "" } });
      expect(r.isError).toBeFalsy();
    }
    const limited = await c.callTool({ name: "list_directory", arguments: { path: "" } });
    expect(limited.isError).toBe(true);
    expect(limited.structuredContent).toMatchObject({ code: "RATE_LIMITED", limit: 60, window: "minute", retryAfterSeconds: 30 });
    // A different client of the same tenant is not affected.
    const other = await client({ clientId: "another-client" });
    expect((await other.callTool({ name: "list_directory", arguments: { path: "" } })).isError).toBeFalsy();
  });

  it("counts but never blocks an unmetered tenant", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: true });
    fake.tenants.setUsage("tenant-1", MONTH, { agentOperations: 500 });
    const c = await client();
    const search = await c.callTool({ name: "semantic_search", arguments: { query: "milestones" } });
    expect(search.isError).toBeFalsy();
    expect(await fake.tenants.getUsage("tenant-1", MONTH)).toEqual({ agentOperations: 501, semanticSearches: 1, egressBytes: 0 });
  });

  it("keeps counting an unmetered tenant's reads even past the point an equivalent metered tenant would trickle", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: true });
    fake.tenants.setUsage("tenant-1", MONTH, { agentOperations: 500 });
    const c = await client();
    const read1 = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(read1.isError).toBeFalsy();
    const read2 = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(read2.isError).toBeFalsy();
    expect(await fake.tenants.getUsage("tenant-1", MONTH)).toEqual({ agentOperations: 502, semanticSearches: 0, egressBytes: 0 });
  });

  it("treats a tenant from TENANTS with no row as pro + unmetered, and an unknown tenant as free", async () => {
    const founder = TENANT_IDS[0];
    const cFounder = await client({ tenantId: founder });
    expect(((await cFounder.callTool({ name: "get_usage", arguments: {} })).structuredContent as { plan: string; unmetered: boolean })).toMatchObject({ plan: "pro", unmetered: true });
    const cUnknown = await client({ tenantId: "00000000-0000-4000-8000-000000000000" });
    expect(((await cUnknown.callTool({ name: "get_usage", arguments: {} })).structuredContent as { plan: string; unmetered: boolean })).toMatchObject({ plan: "free", unmetered: false });
  });

  it("get_usage reports the plan, counters, limits, reset and client, and is not itself counted", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "personal", unmetered: false });
    fake.tenants.setUsage("tenant-1", MONTH, { agentOperations: 12, semanticSearches: 7 });
    const c = await client();
    const result = await c.callTool({ name: "get_usage", arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      plan: "personal",
      unmetered: false,
      firstParty: false,
      client: "test-client",
      period: { month: "2026-10", resetsAt: "2026-11-01T00:00:00.000Z" },
      usage: {
        agentOperations: { used: 12, limit: 10_000 },
        semanticSearches: { used: 7, limit: null },
        attachmentStorage: { usedBytes: 0, limitBytes: 10_000_000_000 },
        egress: { usedBytes: 0, limitBytes: 10_000_000_000 },
      },
      rateLimits: { operationsPerMinute: 60 },
      maxVaults: 5,
      maxFileSizeBytes: 100_000_000,
    });
    expect(firstText(result)).toBe(
      "Plan personal.\n2026-10: 12 of 10000 agent operations, 7 semantic searches.\nResets 2026-11-01T00:00:00.000Z. Rate limit: 60 operations per minute per client.",
    );
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).agentOperations).toBe(12);
  });

  it("fails open when the metering store is unavailable", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.tenants.failNext = new Error("ProvisionedThroughputExceededException");
    const c = await client();
    const result = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
  });

  it("caches the tenant record for a minute", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    const c = await client();
    await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    fake.tenants.setTenant("tenant-1", { plan: "pro", unmetered: false });
    const result = await c.callTool({ name: "get_usage", arguments: {} });
    expect((result.structuredContent as { plan: string }).plan).toBe("free");
  });

  it("a trickled semantic_search still consumes its own semantic-search counter, leaving operations exhausted", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.tenants.setUsage("tenant-1", MONTH, { agentOperations: 500, semanticSearches: 5 });
    const c = await client();
    const search = await c.callTool({ name: "semantic_search", arguments: { query: "milestones" } });
    expect(search.isError).toBeFalsy();
    expect(await fake.tenants.getUsage("tenant-1", MONTH)).toEqual({ agentOperations: 500, semanticSearches: 6, egressBytes: 0 });
  });

  it("rate-keys a call with no clientId under 'unknown'", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    const c = await client({ clientId: null });
    const result = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
    const key = Array.from(fake.tenants.rates.keys()).find((k) => k.includes("#unknown#ops#"));
    expect(key).toBeDefined();
  });

  it("fails open when incrementUsage throws after the decision", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    const c = await client();
    fake.tenants.failUsageIncrement = new Error("ProvisionedThroughputExceededException");
    const result = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBeFalsy();
  });

  it("does not swallow a tool's own error, and still counts the call that gated through", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.vault.errorOnPath = { path: "Projects/Roadmap.md", error: new Error("boom") };
    const c = await client();
    const result = await c.callTool({ name: "read_note", arguments: { path: "Projects/Roadmap.md" } });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "UPSTREAM_ERROR" });
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).agentOperations).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Attachments (docs/specs/2026-10-04-m4-attachments-design.md).
// tenant-1 defaults to pro + unmetered (see createFakeDeps), so most happy-path
// tests here run unmodified; plan-gate/cap tests flip plan/overrides per test.
// ---------------------------------------------------------------------------
describe("mcp tools: attachments", () => {
  const NOW = new Date("2026-10-15T12:00:00.000Z");
  const MONTH = "2026-10";
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.martzmakes.com";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps({ "Notes/Hello.md": "# Hello\n" }, [], { now: () => NOW });
  });

  const call = async (name: string, args: Record<string, unknown>) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  function b64(bytes: Buffer): string {
    return bytes.toString("base64");
  }

  describe("list_attachments", () => {
    it("lists non-note files recursively with content type, url and totals, and pages with a cursor", async () => {
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("png-bytes"), "image/png");
      await fake.vault.putObject("vault", "Trips/Sub/map.pdf", Buffer.from("pdf-bytes"), "application/pdf");
      await fake.vault.putObject("vault", "notes.txt", Buffer.from("text-bytes"), "text/plain");

      const r = await call("list_attachments", { limit: 2 });
      const page1 = r.structuredContent as { attachments: Array<Record<string, unknown>>; total: number; nextCursor: string | null };
      expect(page1.total).toBe(3);
      expect(page1.attachments).toHaveLength(2);
      // localeCompare sorts case-insensitively (as list_notes does): "notes.txt" < "Trips/...".
      expect(page1.attachments.map((a) => a.path)).toEqual(["notes.txt", "Trips/photo.png"]);
      expect(page1.attachments[1]).toMatchObject({
        path: "Trips/photo.png",
        size: 9,
        contentType: "image/png",
        url: "https://vault.martzmakes.com/app/v/vault-1/file/Trips/photo.png",
      });
      expect(page1.nextCursor).not.toBeNull();

      const page2 = (await call("list_attachments", { limit: 2, cursor: page1.nextCursor })).structuredContent as typeof page1;
      expect(page2.attachments.map((a) => a.path)).toEqual(["Trips/Sub/map.pdf"]);
      expect(page2.nextCursor).toBeNull();
    });

    it("filters by folder, recursive by default and direct-children only with recursive: false", async () => {
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("a"), "image/png");
      await fake.vault.putObject("vault", "Trips/Sub/map.pdf", Buffer.from("b"), "application/pdf");

      let s = (await call("list_attachments", { folder: "Trips" })).structuredContent as { attachments: Array<{ path: string }> };
      expect(s.attachments.map((a) => a.path)).toEqual(["Trips/photo.png", "Trips/Sub/map.pdf"]);
      s = (await call("list_attachments", { folder: "Trips", recursive: false })).structuredContent as typeof s;
      expect(s.attachments.map((a) => a.path)).toEqual(["Trips/photo.png"]);
    });

    it("rejects a limit outside 1..200 and an invalid cursor", async () => {
      expect((await call("list_attachments", { limit: 0 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await call("list_attachments", { limit: 201 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await call("list_attachments", { cursor: "zzz" })).structuredContent).toMatchObject({ code: "INVALID_CURSOR" });
    });
  });

  it("list_directory includes attachments directly in the folder, not nested ones", async () => {
    await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("a"), "image/png");
    await fake.vault.putObject("vault", "Trips/Sub/map.pdf", Buffer.from("bb"), "application/pdf");

    const r = await call("list_directory", { path: "Trips" });
    expect(r.structuredContent).toMatchObject({
      folders: ["Sub"],
      attachments: [{ path: "Trips/photo.png", size: 1 }],
    });
  });

  describe("get_attachment_url", () => {
    it("resolves an exact path, presigns a download, and counts egress", async () => {
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("12345"), "image/png");
      const r = await call("get_attachment_url", { path: "Trips/photo.png" });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ path: "Trips/photo.png", size: 5, contentType: "image/png" });
      expect((r.structuredContent as { url: string }).url).toBe("https://fake-s3.test/vault/Trips/photo.png?sig=1");
      expect((await fake.tenants.getUsage("tenant-1", MONTH)).egressBytes).toBe(5);
    });

    it("resolves a bare basename, preferring the match in `from`'s folder, else the shortest path", async () => {
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("a"), "image/png");
      await fake.vault.putObject("vault", "Archive/photo.png", Buffer.from("b"), "image/png");

      let r = await call("get_attachment_url", { path: "photo.png", from: "Trips/Rome.md" });
      expect((r.structuredContent as { path: string }).path).toBe("Trips/photo.png");

      r = await call("get_attachment_url", { path: "photo.png", from: "Elsewhere/Note.md" });
      // Neither candidate is in Elsewhere/; "Trips/photo.png" (16 chars) is shorter than
      // "Archive/photo.png" (18 chars), so the shortest path wins.
      expect((r.structuredContent as { path: string }).path).toBe("Trips/photo.png");
    });

    it("NOT_FOUND when nothing resolves", async () => {
      const r = await call("get_attachment_url", { path: "missing.png" });
      expect(r.structuredContent).toMatchObject({ code: "NOT_FOUND" });
    });

    it("refuses a note path (the exact-path HEAD would otherwise resolve any key, notes included), counting no egress", async () => {
      const r = await call("get_attachment_url", { path: "Notes/Hello.md" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await call("read_attachment", { path: "Notes/Hello.md" })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await fake.tenants.getUsage("tenant-1", MONTH)).egressBytes).toBe(0);
    });

    it("pins the served Content-Type to the extension-derived one, and forces a download for script-capable types", async () => {
      // A '.pdf' whose stored Content-Type is text/html (write_attachment lets the caller declare it).
      await fake.vault.putObject("vault", "Docs/report.pdf", Buffer.from("<script>x</script>"), "text/html");
      await fake.vault.putObject("vault", "Docs/logo.svg", Buffer.from("<svg/>"), "image/svg+xml");
      await fake.vault.putObject("vault", "Docs/page.html", Buffer.from("<p>x</p>"), "text/html");

      await call("get_attachment_url", { path: "Docs/report.pdf" });
      await call("get_attachment_url", { path: "Docs/logo.svg" });
      await call("get_attachment_url", { path: "Docs/page.html" });

      expect(fake.vault.presignDownloadCalls.map((c) => [c.name, c.overrides])).toEqual([
        ["Docs/report.pdf", { contentType: "application/pdf" }],
        ["Docs/logo.svg", { contentType: "image/svg+xml", disposition: "attachment" }],
        ["Docs/page.html", { contentType: "application/octet-stream" }],
      ]);
    });

    it("resolves an exact path that lands in S3 after the attachments-list cache was already warmed (cross-container staleness)", async () => {
      // Warm this tenant/vault's 30s attachments-list cache before the file
      // exists -- the same thing happens for real whenever any earlier call
      // (this container's own list_attachments, or a previous
      // get_attachment_url/read_attachment) populated it.
      await call("list_attachments", {});

      // A presigned-POST upload (begin_attachment_upload) lands directly in
      // S3 from the browser: no Lambda container runs for it, so nothing
      // invalidates any container's cached listing. Writing straight to the
      // fake store (bypassing the write_attachment tool, which would
      // invalidate the cache itself) reproduces exactly that.
      await fake.vault.putObject("vault", "Trips/new.png", Buffer.from("12345"), "image/png");

      const r = await call("get_attachment_url", { path: "Trips/new.png" });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ path: "Trips/new.png", size: 5, contentType: "image/png" });
    });

    it("QUOTA_EXCEEDED egress at the monthly limit for a metered tenant; an unmetered tenant is counted and served", async () => {
      fake.tenants.setTenant("tenant-1", { plan: "personal", unmetered: false });
      fake.tenants.setUsage("tenant-1", MONTH, { egressBytes: 10_000_000_000 });
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("12345"), "image/png");

      const refused = await call("get_attachment_url", { path: "Trips/photo.png" });
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "egress", limit: 10_000_000_000 });

      resetEntitlementsCache(); // tenant record is cached for a minute; force the flip to unmetered to be seen now
      fake.tenants.setTenant("tenant-1", { unmetered: true });
      const served = await call("get_attachment_url", { path: "Trips/photo.png" });
      expect(served.isError).toBeFalsy();
      expect((await fake.tenants.getUsage("tenant-1", MONTH)).egressBytes).toBe(10_000_000_005);
    });
  });

  describe("read_attachment", () => {
    it("returns an image content block plus structuredContent without base64, for an image type", async () => {
      const bytes = Buffer.from("fake-png-bytes");
      await fake.vault.putObject("vault", "Trips/photo.png", bytes, "image/png");

      const r = await call("read_attachment", { path: "Trips/photo.png" });
      expect(r.isError).toBeFalsy();
      expect(r.content).toEqual([
        { type: "image", data: b64(bytes), mimeType: "image/png" },
        { type: "text", text: `Trips/photo.png (${bytes.length} bytes, image/png)` },
      ]);
      expect(r.structuredContent).toEqual({ path: "Trips/photo.png", size: bytes.length, contentType: "image/png", url: expect.stringContaining("/file/Trips/photo.png") });
    });

    it("returns base64 in structuredContent for a non-image type", async () => {
      const bytes = Buffer.from("hello world");
      await fake.vault.putObject("vault", "Notes/doc.txt", bytes, "text/plain");

      const r = await call("read_attachment", { path: "Notes/doc.txt" });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ path: "Notes/doc.txt", size: bytes.length, contentType: "text/plain; charset=utf-8", base64: b64(bytes) });
    });

    it("TOO_LARGE above the inline cap, pointing at get_attachment_url", async () => {
      await fake.vault.putObject("vault", "Trips/big.bin", Buffer.alloc(4_000_001), "application/octet-stream");
      const r = await call("read_attachment", { path: "Trips/big.bin" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "TOO_LARGE", size: 4_000_001, maxBytes: 4_000_000 });
      expect(firstText(r)).toContain("get_attachment_url");
    });

    it("the inline cap's base64 fits the MCP Lambda's 6 MB buffered Function URL payload with room for the envelope", () => {
      const base64Bytes = Math.ceil(INLINE_ATTACHMENT_MAX_BYTES / 3) * 4;
      expect(base64Bytes + 256 * 1024).toBeLessThan(LAMBDA_PAYLOAD_MAX_BYTES);
    });

    it("returns base64, not an image content block, for an image type the Claude API rejects in an image block (SVG)", async () => {
      const bytes = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>");
      await fake.vault.putObject("vault", "Trips/logo.svg", bytes, "image/svg+xml");

      const r = await call("read_attachment", { path: "Trips/logo.svg" });
      expect(r.isError).toBeFalsy();
      expect((r.content as Array<{ type: string }>).every((c) => c.type === "text")).toBe(true);
      expect(r.structuredContent).toMatchObject({ path: "Trips/logo.svg", contentType: "image/svg+xml", base64: b64(bytes) });
    });

    it("TOO_LARGE, never buffering the body, when the object grew past the cap between the HEAD and the GET", async () => {
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("small"), "image/png");
      const realGet = fake.vault.getObjectStream.bind(fake.vault);
      fake.vault.getObjectStream = async (kind, name) => {
        // Overwritten (e.g. by a presigned POST up to the plan's per-file cap) after the HEAD.
        await fake.vault.putObject("vault", "Trips/photo.png", Buffer.alloc(4_000_001), "image/png");
        return realGet(kind, name);
      };

      const r = await call("read_attachment", { path: "Trips/photo.png" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "TOO_LARGE", size: 4_000_001, maxBytes: 4_000_000 });
      expect(JSON.stringify(r.content)).not.toContain("AAAA");
    });
  });

  describe("begin_attachment_upload", () => {
    it("presigns a POST bound to the exact key, content type and size, and invalidates caches", async () => {
      const r = await call("begin_attachment_upload", { path: "Trips/big.bin", size: 1000, content_type: "application/octet-stream" });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ path: "Trips/big.bin", method: "POST", maxBytes: 1000 });
      expect((r.structuredContent as { fields: Record<string, string> }).fields).toMatchObject({ key: "Trips/big.bin", "Content-Type": "application/octet-stream" });
    });

    it("PLAN_REQUIRED on a Free tenant, never a presigned url", async () => {
      fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
      const r = await call("begin_attachment_upload", { path: "Trips/photo.png", size: 100 });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "PLAN_REQUIRED", feature: "attachments", plan: "free", requiredPlan: "personal" });
    });

    it("refuses a .md path before any S3 call", async () => {
      const r = await call("begin_attachment_upload", { path: "Notes/Hello.md", size: 100 });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("rejects a non-positive or non-integer size", async () => {
      expect((await call("begin_attachment_upload", { path: "a.bin", size: 0 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await call("begin_attachment_upload", { path: "a.bin", size: 1.5 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("QUOTA_EXCEEDED fileSize above the plan's maxFileSizeBytes", async () => {
      const r = await call("begin_attachment_upload", { path: "a.bin", size: 600_000_000 });
      expect(r.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "fileSize", limit: 500_000_000 });
    });

    it("QUOTA_EXCEEDED attachmentStorage when used + size would exceed a lowered storage cap", async () => {
      fake.tenants.setTenant("tenant-1", { overrides: { attachmentStorageBytes: 1000 } });
      await fake.vault.putObject("vault", "Trips/existing.bin", Buffer.alloc(900), "application/octet-stream");
      const r = await call("begin_attachment_upload", { path: "Trips/new.bin", size: 200 });
      expect(r.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "attachmentStorage", used: 900, limit: 1000, size: 200 });
    });
  });

  describe("write_attachment", () => {
    it("decodes base64, writes the object, returns size/etag/url, and invalidates the attachments list cache", async () => {
      await call("list_attachments", {}); // populate the (empty) list cache
      const bytes = Buffer.from("hello attachment");
      const r = await call("write_attachment", { path: "Notes/doc.txt", base64: b64(bytes) });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ path: "Notes/doc.txt", size: bytes.length });
      expect(typeof (r.structuredContent as { etag: string }).etag).toBe("string");

      const after = (await call("list_attachments", {})).structuredContent as { attachments: Array<{ path: string }> };
      expect(after.attachments.map((a) => a.path)).toEqual(["Notes/doc.txt"]);
    });

    it("PLAN_REQUIRED on a Free tenant, never writing the object", async () => {
      fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
      const r = await call("write_attachment", { path: "Notes/doc.txt", base64: b64(Buffer.from("x")) });
      expect(r.structuredContent).toMatchObject({ code: "PLAN_REQUIRED" });
      expect(await fake.vault.headObject("vault", "Notes/doc.txt")).toBeNull();
    });

    it("refuses a .md path before any S3 call", async () => {
      const r = await call("write_attachment", { path: "Notes/Hello.md", base64: b64(Buffer.from("x")) });
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("rejects invalid base64", async () => {
      const r = await call("write_attachment", { path: "Notes/doc.txt", base64: "not-valid-base64!!" });
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    });

    it("rejects content above the inline cap, pointing at begin_attachment_upload", async () => {
      const r = await call("write_attachment", { path: "Notes/big.bin", base64: b64(Buffer.alloc(4_000_001)) });
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(firstText(r)).toContain("begin_attachment_upload");
    });

    it("QUOTA_EXCEEDED fileSize above a lowered per-file cap", async () => {
      fake.tenants.setTenant("tenant-1", { overrides: { maxFileSizeBytes: 10 } });
      const r = await call("write_attachment", { path: "Notes/doc.txt", base64: b64(Buffer.alloc(20)) });
      expect(r.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "fileSize", size: 20, limit: 10 });
    });

    it("QUOTA_EXCEEDED attachmentStorage when used + size would exceed a lowered storage cap", async () => {
      fake.tenants.setTenant("tenant-1", { overrides: { attachmentStorageBytes: 1000 } });
      await fake.vault.putObject("vault", "Trips/existing.bin", Buffer.alloc(900), "application/octet-stream");
      const r = await call("write_attachment", { path: "Trips/new.bin", base64: b64(Buffer.alloc(200)) });
      expect(r.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "attachmentStorage", used: 900, limit: 1000 });
    });

    it("rejects a malformed content_type", async () => {
      const r = await call("write_attachment", { path: "Notes/doc.txt", base64: b64(Buffer.from("x")), content_type: "not-a-type" });
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    });
  });

  describe("delete_attachment", () => {
    it("deletes an existing attachment and invalidates caches", async () => {
      await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("a"), "image/png");
      await call("list_attachments", {}); // populate the cache with photo.png present
      const r = await call("delete_attachment", { path: "Trips/photo.png" });
      expect(r.structuredContent).toEqual({ deleted: true });
      expect(await fake.vault.headObject("vault", "Trips/photo.png")).toBeNull();
      const after = (await call("list_attachments", {})).structuredContent as { attachments: unknown[] };
      expect(after.attachments).toEqual([]);
    });

    it("NOT_FOUND when the attachment does not exist", async () => {
      const r = await call("delete_attachment", { path: "Trips/missing.png" });
      expect(r.structuredContent).toMatchObject({ code: "NOT_FOUND" });
    });

    it("refuses a .md path before any S3 call", async () => {
      const r = await call("delete_attachment", { path: "Notes/Hello.md" });
      expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(await fake.vault.read("Notes/Hello.md")).not.toBeNull(); // the note is untouched
    });
  });

  it("get_usage reports attachmentStorage, egress and maxFileSizeBytes", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "personal", unmetered: false });
    await fake.vault.putObject("vault", "Trips/photo.png", Buffer.alloc(123), "image/png");
    const r = await call("get_usage", {});
    expect(r.structuredContent).toMatchObject({
      usage: {
        attachmentStorage: { usedBytes: 123, limitBytes: 10_000_000_000 },
        egress: { usedBytes: 0, limitBytes: 10_000_000_000 },
      },
      maxFileSizeBytes: 100_000_000,
    });
  });

  it("meters list_attachments, get_attachment_url and write_attachment as agent operations", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "personal", unmetered: false });
    await fake.vault.putObject("vault", "Trips/photo.png", Buffer.from("a"), "image/png");
    await call("list_attachments", {});
    await call("get_attachment_url", { path: "Trips/photo.png" });
    await call("write_attachment", { path: "Notes/doc.txt", base64: b64(Buffer.from("x")) });
    expect((await fake.tenants.getUsage("tenant-1", MONTH)).agentOperations).toBe(3);
  });
});

describe("mcp tools: list_notes and list_tasks", () => {
  const SEED_Q = {
    "Projects/A.md": "---\ntags: [project, project/vault]\n---\n# Alpha\n\n- [ ] a1\n- [x] a2\n",
    "Projects/Sub/B.md": "---\ntags: [project]\n---\n# Beta\n\n- [ ] b1\n",
    "Journal/C.md": "# Charlie\n\n#daily\n\nprose\n",
    "Journal/D.md": "# Delta\n\n- [x] d1\n",
  };
  let fake: FakeDeps;
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.martzmakes.com";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED_Q);
    fake.index.setGraphNote("Projects/A.md", { modified: "2026-03-01T00:00:00.000Z" });
    fake.index.setGraphNote("Projects/Sub/B.md", { modified: "2026-01-01T00:00:00.000Z" });
    fake.index.setGraphNote("Journal/C.md", { modified: "2026-02-01T00:00:00.000Z" });
    fake.index.setGraphNote("Journal/D.md", { modified: "2026-04-01T00:00:00.000Z" });
  });
  const call = async (name: string, args: Record<string, unknown>) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  it("lists the whole vault recursively by path with totals and urls", async () => {
    const r = await call("list_notes", {});
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent as { notes: Array<Record<string, unknown>>; total: number; nextCursor: string | null };
    expect(s.total).toBe(4);
    expect(s.nextCursor).toBeNull();
    expect(s.notes.map((n) => n.path)).toEqual(["Journal/C.md", "Journal/D.md", "Projects/A.md", "Projects/Sub/B.md"]);
    expect(s.notes[2]).toMatchObject({
      // GraphNote.title is parseNote's title (frontmatter title, else the filename stem) per the
      // established convention in src/core/obsidian.ts — not the first heading. Projects/A.md has
      // no frontmatter title, so its title is the stem "A", not the brief's assumed "Alpha".
      title: "A",
      tags: ["project", "project/vault"],
      openTasks: 1,
      doneTasks: 1,
      sourceModified: null,
      url: "https://vault.martzmakes.com/app/v/vault-1/note/Projects/A.md",
    });
    expect(typeof s.notes[2].size).toBe("number");
    expect(firstText(r).split("\n")[0]).toBe("Notes under /: 4 of 4");
  });

  it("filters by folder, direct children only when recursive is false, and by tag including nested tags", async () => {
    let s = (await call("list_notes", { folder: "Projects" })).structuredContent as { notes: Array<{ path: string }>; total: number };
    expect(s.notes.map((n) => n.path)).toEqual(["Projects/A.md", "Projects/Sub/B.md"]);
    s = (await call("list_notes", { folder: "Projects", recursive: false })).structuredContent as typeof s;
    expect(s.notes.map((n) => n.path)).toEqual(["Projects/A.md"]);
    s = (await call("list_notes", { tag: "#Project" })).structuredContent as typeof s;
    expect(s.notes.map((n) => n.path)).toEqual(["Projects/A.md", "Projects/Sub/B.md"]);
    s = (await call("list_notes", { tag: "project/vault" })).structuredContent as typeof s;
    expect(s.notes.map((n) => n.path)).toEqual(["Projects/A.md"]);
    s = (await call("list_notes", { tag: "daily" })).structuredContent as typeof s;
    expect(s.notes.map((n) => n.path)).toEqual(["Journal/C.md"]);
  });

  it('normalizes a trailing slash and a bare "."/"./" on the folder filter instead of matching nothing', async () => {
    type S = { notes: Array<{ path: string }> };
    const plain = (await call("list_notes", { folder: "Projects" })).structuredContent as S;
    const trailingSlash = (await call("list_notes", { folder: "Projects/" })).structuredContent as S;
    expect(trailingSlash.notes.map((n) => n.path)).toEqual(plain.notes.map((n) => n.path));
    expect(trailingSlash.notes.length).toBeGreaterThan(0);

    const whole = (await call("list_notes", {})).structuredContent as S;
    for (const dotLike of [".", "./", "/"]) {
      const s = (await call("list_notes", { folder: dotLike })).structuredContent as S;
      expect(s.notes.map((n) => n.path)).toEqual(whole.notes.map((n) => n.path));
    }
  });

  it("sorts by modified (newest first by default) and by title", async () => {
    let s = (await call("list_notes", { sort: "modified" })).structuredContent as { notes: Array<{ path: string }> };
    expect(s.notes.map((n) => n.path)).toEqual(["Journal/D.md", "Projects/A.md", "Journal/C.md", "Projects/Sub/B.md"]);
    s = (await call("list_notes", { sort: "modified", order: "asc" })).structuredContent as typeof s;
    expect(s.notes[0].path).toBe("Projects/Sub/B.md");
    s = (await call("list_notes", { sort: "title" })).structuredContent as typeof s;
    expect(s.notes.map((n) => n.path)).toEqual(["Projects/A.md", "Projects/Sub/B.md", "Journal/C.md", "Journal/D.md"]);
  });

  it("pages with a cursor and refuses a cursor issued for other filters", async () => {
    const page1Result = await call("list_notes", { limit: 3 });
    const page1 = page1Result.structuredContent as { notes: Array<{ path: string }>; total: number; nextCursor: string | null };
    expect(page1.notes).toHaveLength(3);
    expect(page1.total).toBe(4);
    expect(page1.nextCursor).not.toBeNull();
    expect(firstText(page1Result)).toContain(`next cursor: ${page1.nextCursor}`);
    const page2 = (await call("list_notes", { limit: 3, cursor: page1.nextCursor })).structuredContent as typeof page1;
    expect(page2.notes.map((n) => n.path)).toEqual(["Projects/Sub/B.md"]);
    expect(page2.nextCursor).toBeNull();
    const bad = await call("list_notes", { limit: 3, cursor: page1.nextCursor, tag: "project" });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent).toMatchObject({ code: "INVALID_CURSOR" });
    const garbage = await call("list_notes", { cursor: "zzz" });
    expect(garbage.structuredContent).toMatchObject({ code: "INVALID_CURSOR", cursor: "zzz" });
  });

  it("rejects a limit outside 1..200", async () => {
    expect((await call("list_notes", { limit: 0 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((await call("list_notes", { limit: 201 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("defaults size, modified and task counts for a graph note written before this change", async () => {
    fake.index.setGraphNote("Journal/C.md", { size: undefined, modified: undefined, openTasks: undefined, doneTasks: undefined, sourceModified: undefined });
    const s = (await call("list_notes", { folder: "Journal", recursive: false })).structuredContent as { notes: Array<Record<string, unknown>> };
    expect(s.notes.find((n) => n.path === "Journal/C.md")).toMatchObject({ size: 0, modified: "1970-01-01T00:00:00.000Z", sourceModified: null, openTasks: 0, doneTasks: 0 });
    // Sorting by modified treats the missing field as the epoch: old notes sort last, in path order.
    const sorted = (await call("list_notes", { sort: "modified" })).structuredContent as { notes: Array<{ path: string }> };
    expect(sorted.notes.map((n) => n.path)).toEqual(["Journal/D.md", "Projects/A.md", "Projects/Sub/B.md", "Journal/C.md"]);
  });

  it("lists open tasks by default with note, line, heading and url, filters by status/folder/tag, and pages", async () => {
    const r = await call("list_tasks", {});
    let s = r.structuredContent as { tasks: Array<Record<string, unknown>>; total: number; nextCursor: string | null };
    expect(s.total).toBe(2);
    expect(s.tasks).toEqual([
      { path: "Projects/A.md", line: 3, text: "a1", done: false, heading: "Alpha", url: "https://vault.martzmakes.com/app/v/vault-1/note/Projects/A.md#Alpha" },
      { path: "Projects/Sub/B.md", line: 3, text: "b1", done: false, heading: "Beta", url: "https://vault.martzmakes.com/app/v/vault-1/note/Projects/Sub/B.md#Beta" },
    ]);
    expect(firstText(r).split("\n")[0]).toBe("Tasks (open) under /: 2 of 2");
    s = (await call("list_tasks", { status: "done" })).structuredContent as typeof s;
    // Brief literally said ["a2", "d1"] here, which is irreconcilable with the explicitly-documented
    // path-then-line ordering ("Journal/D.md comes first") asserted two lines below for the "all" case:
    // filtering that same global order down to done-only tasks gives d1 before a2, not the reverse.
    // Treating it as a typo in the brief; see task-6-report.md.
    expect(s.tasks.map((t) => t.text)).toEqual(["d1", "a2"]);
    s = (await call("list_tasks", { status: "all", folder: "Projects" })).structuredContent as typeof s;
    expect(s.tasks.map((t) => t.text)).toEqual(["a1", "a2", "b1"]);
    s = (await call("list_tasks", { status: "all", tag: "project/vault" })).structuredContent as typeof s;
    expect(s.tasks.map((t) => t.text)).toEqual(["a1", "a2"]);
    const p1Result = await call("list_tasks", { status: "all", limit: 2 });
    const p1 = p1Result.structuredContent as typeof s;
    expect(firstText(p1Result)).toContain(`next cursor: ${p1.nextCursor}`);
    const p2 = (await call("list_tasks", { status: "all", limit: 2, cursor: p1.nextCursor })).structuredContent as typeof s;
    expect([...p1.tasks, ...p2.tasks].map((t) => t.text)).toEqual(["d1", "a1", "a2", "b1"]);
    expect(p2.nextCursor).toBeNull();
    expect((await call("list_tasks", { cursor: p1.nextCursor, status: "open" })).structuredContent).toMatchObject({ code: "INVALID_CURSOR" });
  });

  it("meters both list tools as read-only operations", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    await call("list_notes", {});
    await call("list_tasks", {});
    expect((await fake.tenants.getUsage("tenant-1", monthKey(new Date()))).agentOperations).toBe(2);
  });

  it("complete_task flips one checkbox under a conditional write and leaves frontmatter byte for byte", async () => {
    const before = (await fake.vault.read("Projects/A.md"))!;
    const r = await call("complete_task", { path: "Projects/A.md", line: 3, expect_text: "a1" });
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent as Record<string, unknown>;
    expect(s).toMatchObject({ path: "Projects/A.md", line: 3, done: true, text: "a1", index: { status: "queued" } });
    expect(typeof s.etag).toBe("string");
    const after = (await fake.vault.read("Projects/A.md"))!;
    expect(after.content).toBe(before.content.replace("- [ ] a1", "- [x] a1"));
    expect(after.content.startsWith("---\ntags: [project, project/vault]\n---\n")).toBe(true);
    expect(firstText(r)).toContain('Marked "a1" done in Projects/A.md (line 3');
    const reopen = await call("complete_task", { path: "Projects/A.md", line: 3, done: false });
    expect((reopen.structuredContent as { done: boolean }).done).toBe(false);
    expect((await fake.vault.read("Projects/A.md"))!.content).toBe(before.content);
  });

  it("complete_task refuses a mismatched expect_text, a non-task line and a missing note", async () => {
    let r = await call("complete_task", { path: "Projects/A.md", line: 3, expect_text: "something else" });
    expect(r.structuredContent).toEqual({ code: "TASK_MISMATCH", message: expect.any(String), path: "Projects/A.md", line: 3, currentText: "a1" });
    r = await call("complete_task", { path: "Projects/A.md", line: 1 });
    expect(r.structuredContent).toMatchObject({ code: "TASK_MISMATCH", currentText: "# Alpha" });
    r = await call("complete_task", { path: "Nowhere.md", line: 1 });
    expect(r.structuredContent).toMatchObject({ code: "NOT_FOUND" });
  });

  it("complete_task honours if_match and surfaces ETAG_CONFLICT", async () => {
    const r = await call("complete_task", { path: "Projects/A.md", line: 3, if_match: "stale" });
    expect(r.structuredContent).toMatchObject({ code: "ETAG_CONFLICT", path: "Projects/A.md" });
  });

  it("complete_task is metered as a write (refused when operations are exhausted)", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    fake.tenants.setUsage("tenant-1", monthKey(new Date()), { agentOperations: 500 });
    const r = await call("complete_task", { path: "Projects/A.md", line: 3 });
    expect(r.structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", quota: "agentOperations" });
  });

  it("read_note carries url (with the heading anchor when asked) and raw; searches carry url", async () => {
    let r = await call("read_note", { path: "Projects/A.md" });
    expect(r.structuredContent).toMatchObject({ url: "https://vault.martzmakes.com/app/v/vault-1/note/Projects/A.md" });
    expect((r.structuredContent as { raw: string }).raw).toBe((await fake.vault.read("Projects/A.md"))!.content);
    r = await call("read_note", { path: "Projects/A.md", heading: "Alpha" });
    expect(r.structuredContent).toMatchObject({ url: "https://vault.martzmakes.com/app/v/vault-1/note/Projects/A.md#Alpha" });
    r = await call("search_text", { query: "Alpha" });
    const hit = (r.structuredContent as { results: Array<{ path: string; url: string }> }).results.find((x) => x.path === "Projects/A.md");
    expect(hit?.url).toBe("https://vault.martzmakes.com/app/v/vault-1/note/Projects/A.md");
  });
});

describe("mcp tools: list_tags and list_clients", () => {
  const SEED_T = {
    "A.md": "---\ntags: [project, project/vault]\n---\n# A\n",
    "B.md": "---\ntags: [project]\n---\n# B\n\n#daily\n",
    "C.md": "# C\n\nno tags\n",
    "D.md": "---\ntags: [Project]\n---\n# D\n",
  };
  let fake: FakeDeps;
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.martzmakes.com";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED_T);
  });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  it("list_tags counts notes per tag case-insensitively (so it agrees with list_notes' tag filter), sorted by count then name", async () => {
    const r = await call("list_tags");
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toEqual({
      tags: [
        { tag: "project", count: 3 },
        { tag: "daily", count: 1 },
        { tag: "project/vault", count: 1 },
      ],
      total: 3,
    });
    expect(firstText(r)).toContain("project (3)");
  });

  it("list_tags on an untagged vault returns an empty list", async () => {
    fake = createFakeDeps({ "C.md": "# C\n" });
    const r = await call("list_tags");
    expect(r.structuredContent).toEqual({ tags: [], total: 0 });
  });

  it("list_clients returns the registry's clients for the signed-in email with the first-party flag", async () => {
    fake.clients.set("matt@example.com", [
      { clientId: "https://vault.martzmakes.com/app/oauth-client.json", name: "vault.martzmakes.com/app/oauth-client.json", scope: "mcp:read mcp:tools", sessions: 1, firstSeen: "2026-10-01T00:00:00.000Z", lastSeen: "2026-10-02T00:00:00.000Z" },
      { clientId: "dcr-1", name: "Claude", scope: "mcp:read mcp:tools", sessions: 2, firstSeen: "2026-09-30T00:00:00.000Z", lastSeen: "2026-10-01T00:00:00.000Z" },
    ]);
    const r = await call("list_clients");
    expect(r.isError).toBeFalsy();
    const s = r.structuredContent as { clients: Array<{ clientId: string; firstParty: boolean }> };
    expect(s.clients.map((c) => [c.clientId, c.firstParty])).toEqual([
      ["https://vault.martzmakes.com/app/oauth-client.json", true],
      ["dcr-1", false],
    ]);
    expect(firstText(r)).toContain("Claude");
  });

  it("list_clients surfaces a registry failure as UPSTREAM_ERROR dynamodb", async () => {
    fake.clients.failNext = Object.assign(new Error("boom"), { name: "ResourceNotFoundException" });
    const r = await call("list_clients");
    expect(r.structuredContent).toMatchObject({ code: "UPSTREAM_ERROR", service: "dynamodb" });
  });
});

// ---------------------------------------------------------------------------
// Vault layout: deps.stores(vaultId), withVault's resolution
// order (arg -> default -> single vault -> VAULT_NOT_FOUND), list_vaults,
// create_vault, and source_modified on write_note/read_note.
// ---------------------------------------------------------------------------
describe("mcp tools: vault resolution", () => {
  const NOW_ISO = "2026-10-02T00:00:00.000Z";
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED);
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  it("uses the default vault when no argument is given", async () => {
    const r = await call("read_note", { path: "Projects/Milestones.md" });
    expect(r.isError).toBeUndefined();
    expect((r.structuredContent as any).url).toBe("https://vault.example/app/v/vault-1/note/Projects/Milestones.md");
  });

  it("accepts the vault by id and by case-insensitive name", async () => {
    expect((await call("read_note", { path: "Projects/Milestones.md", vault: "vault-1" })).isError).toBeUndefined();
    expect((await call("read_note", { path: "Projects/Milestones.md", vault: "main" })).isError).toBeUndefined();
  });

  it("is VAULT_NOT_FOUND for an unknown vault", async () => {
    const r = await call("list_directory", { vault: "nope" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ code: "VAULT_NOT_FOUND", vault: "nope" });
  });

  it("falls back to the single vault when the tenant has one but no default", async () => {
    fake.tenants.setTenant("tenant-1", { defaultVaultId: null });
    resetEntitlementsCache();
    expect((await call("list_directory", {})).isError).toBeUndefined();
  });

  it("is VAULT_NOT_FOUND with 'call list_vaults' when there are no vaults", async () => {
    fake.tenants.vaults.set("tenant-1", []);
    fake.tenants.setTenant("tenant-1", { defaultVaultId: null });
    resetEntitlementsCache();
    const r = await call("list_directory", {});
    expect(r.structuredContent).toMatchObject({ code: "VAULT_NOT_FOUND" });
    expect(firstText(r)).toContain("call list_vaults");
  });

  it("re-checks the table when a vault argument misses the cached list (created through another container)", async () => {
    expect((await call("list_directory", {})).isError).toBeUndefined(); // caches [vault-1]
    fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: NOW_ISO, updatedAt: NOW_ISO });
    expect((await call("list_directory", { vault: "vault-2" })).isError).toBeUndefined();
    expect((await call("list_directory", { vault: "work" })).isError).toBeUndefined();
  });

  it("open_vault_viewer returns the resolved vault id so the viewer stays in that vault", async () => {
    fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: NOW_ISO, updatedAt: NOW_ISO });
    resetEntitlementsCache();
    const r = await call("open_vault_viewer", { path: "Only.md", vault: "Work" });
    expect(r.structuredContent).toEqual({ path: "Only.md", vault: "vault-2" });
  });

  it("move_note returns the moved note's url in the vault it was moved in", async () => {
    fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: NOW_ISO, updatedAt: NOW_ISO });
    resetEntitlementsCache();
    await call("write_note", { path: "A.md", content: "# A\n", vault: "vault-2" });
    const r = await call("move_note", { from: "A.md", to: "Dir/B.md", vault: "vault-2" });
    expect(r.structuredContent).toMatchObject({ to: "Dir/B.md", url: "https://vault.example/app/v/vault-2/note/Dir/B.md" });
  });

  it("routes a second vault's calls to its own stores", async () => {
    fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: NOW_ISO, updatedAt: NOW_ISO });
    resetEntitlementsCache();
    await call("write_note", { path: "Only.md", content: "# Only\n", vault: "vault-2" });
    expect(await fake.vault.read("Only.md")).toBeNull();
    expect((await call("read_note", { path: "Only.md", vault: "Work" })).isError).toBeUndefined();
  });
});

describe("mcp tools: list_vaults / create_vault", () => {
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED);
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  it("lists vaults with the default flagged", async () => {
    const r = await call("list_vaults", {});
    expect(r.structuredContent).toEqual({
      vaults: [{ id: "vault-1", name: "Main", createdAt: expect.any(String), isDefault: true }],
      defaultVaultId: "vault-1",
    });
  });

  it("creates a vault, trims the name, and does not change the default unless asked", async () => {
    const r = await call("create_vault", { name: "  Work  " });
    expect(r.structuredContent).toMatchObject({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: "Work", isDefault: false });
    const r2 = await call("create_vault", { name: "Archive", make_default: true });
    expect((r2.structuredContent as any).isDefault).toBe(true);
    expect((await call("list_vaults", {})).structuredContent).toMatchObject({ defaultVaultId: (r2.structuredContent as any).id });
  });

  it("makes the first vault the default", async () => {
    fake.tenants.vaults.set("tenant-1", []);
    fake.tenants.setTenant("tenant-1", { defaultVaultId: null });
    resetEntitlementsCache();
    const r = await call("create_vault", { name: "First" });
    expect((r.structuredContent as any).isDefault).toBe(true);
  });

  it("checks duplicate names and the quota against the table, not a stale cached list", async () => {
    expect((await call("list_vaults", {})).isError).toBeUndefined(); // caches [Main]
    // Another container creates "Work" meanwhile.
    fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z" });
    expect((await call("create_vault", { name: "work" })).structuredContent).toMatchObject({ code: "VAULT_EXISTS" });
    fake.tenants.setTenant("tenant-1", { plan: "personal", unmetered: false, overrides: { maxVaults: 2 } });
    resetEntitlementsCache();
    expect((await call("list_vaults", {})).isError).toBeUndefined(); // re-caches [Main, Work]
    fake.tenants.vaults.set("tenant-1", [...(fake.tenants.vaults.get("tenant-1") ?? []), { vaultId: "vault-3", name: "Zed", createdAt: "x", updatedAt: "x" }]);
    expect((await call("create_vault", { name: "Fourth" })).structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", limit: 2, used: 3 });
  });

  it("rejects a name shaped like a vault id (ids match before names, so it could never be addressed by name)", async () => {
    const r = await call("create_vault", { name: "0a1b2c3d-0000-4000-8000-000000000000" });
    expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("rejects duplicate names case-insensitively and bad lengths", async () => {
    expect((await call("create_vault", { name: "MAIN" })).structuredContent).toMatchObject({ code: "VAULT_EXISTS" });
    expect((await call("create_vault", { name: "   " })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((await call("create_vault", { name: "x".repeat(65) })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("enforces maxVaults for metered tenants and not for unmetered ones", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    resetEntitlementsCache();
    expect((await call("create_vault", { name: "Second" })).structuredContent).toMatchObject({ code: "QUOTA_EXCEEDED", limit: 1, used: 1 });
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: true });
    resetEntitlementsCache();
    expect((await call("create_vault", { name: "Second" })).isError).toBeUndefined();
  });
});

describe("mcp tools: source_modified", () => {
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED);
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  it("stores source_modified as metadata and read_note returns it with modified", async () => {
    await call("write_note", { path: "S.md", content: "# S\n", source_modified: "2025-05-05T05:05:05.000Z" });
    const r = await call("read_note", { path: "S.md" });
    expect(r.structuredContent).toMatchObject({ sourceModified: "2025-05-05T05:05:05.000Z", modified: expect.any(String) });
  });

  it("rejects a non-ISO source_modified", async () => {
    expect((await call("write_note", { path: "S.md", content: "x", source_modified: "yesterday" })).structuredContent).toMatchObject({
      code: "INVALID_ARGUMENT",
    });
  });

  it("a write without source_modified clears it", async () => {
    await call("write_note", { path: "S.md", content: "# S\n", source_modified: "2025-05-05T05:05:05.000Z" });
    await call("write_note", { path: "S.md", content: "# S2\n" });
    expect((await call("read_note", { path: "S.md" })).structuredContent).toMatchObject({ sourceModified: null });
  });
});

// ---------------------------------------------------------------------------
// Import/export jobs: import_begin/import_commit/export_begin/get_job_status/
// list_jobs. These tools only write JOB# rows, presign S3 URLs and enqueue —
// src/jobs/handler.ts (not under test here) does the real unzip/zip.
// ---------------------------------------------------------------------------
describe("mcp tools: import/export jobs", () => {
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps(SEED);
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };

  it("import_begin writes an uploading row and returns a presigned PUT URL that expires in the future", async () => {
    const r = await call("import_begin", { filename: "MyVault.zip" });
    expect(r.isError).toBeUndefined();
    const sc = r.structuredContent as any;
    expect(sc).toMatchObject({
      jobId: expect.stringMatching(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/),
      method: "PUT",
      headers: { "Content-Type": "application/zip" },
      maxBytes: MAX_ZIP_BYTES,
    });
    expect(new Date(sc.expiresAt).getTime()).toBeGreaterThan(Date.now());
    const job = await fake.tenants.getJob("tenant-1", sc.jobId);
    expect(job).toMatchObject({
      status: "uploading",
      type: "import",
      vaultId: "vault-1",
      filename: "MyVault.zip",
      counts: { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 },
    });
  });

  it("import_begin without a filename leaves it unset", async () => {
    const r = await call("import_begin", {});
    const job = await fake.tenants.getJob("tenant-1", (r.structuredContent as any).jobId);
    expect(job?.filename).toBeUndefined();
  });

  it("import_commit before the upload PUT is INVALID_ARGUMENT 'upload not found'", async () => {
    const begin = await call("import_begin", {});
    const jobId = (begin.structuredContent as any).jobId;
    const r = await call("import_commit", { job_id: jobId });
    expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(firstText(r)).toContain("upload not found");
  });

  it("import_commit rejects a malformed job_id without touching the store", async () => {
    const r = await call("import_commit", { job_id: "not-a-job-id" });
    expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("import_commit is JOB_NOT_FOUND for an unknown job id", async () => {
    const r = await call("import_commit", { job_id: "20261003T140000Z-0000aaaa" });
    expect(r.structuredContent).toMatchObject({ code: "JOB_NOT_FOUND" });
  });

  it("import_commit after a fake upload sets counts.bytes, queues the job and enqueues exactly one message", async () => {
    const begin = await call("import_begin", {});
    const jobId = (begin.structuredContent as any).jobId;
    await fake.vault.putObject("imports", `${jobId}.zip`, Buffer.from("zip bytes"), "application/zip");
    const r = await call("import_commit", { job_id: jobId });
    expect(r.isError).toBeUndefined();
    expect(r.structuredContent).toEqual({ jobId, status: "queued" });
    const job = await fake.tenants.getJob("tenant-1", jobId);
    expect(job).toMatchObject({ status: "queued", counts: { bytes: Buffer.byteLength("zip bytes") } });
    expect(fake.jobs.messages).toEqual([{ tenantId: "tenant-1", vaultId: "vault-1", jobId, type: "import" }]);
  });

  it("import_commit on an already-queued job is INVALID_ARGUMENT naming the current status", async () => {
    const begin = await call("import_begin", {});
    const jobId = (begin.structuredContent as any).jobId;
    await fake.vault.putObject("imports", `${jobId}.zip`, Buffer.from("x"), "application/zip");
    await call("import_commit", { job_id: jobId });
    const r = await call("import_commit", { job_id: jobId });
    expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(firstText(r)).toContain("job is queued");
    expect(fake.jobs.messages).toHaveLength(1); // not enqueued twice
  });

  it("import_commit fails the job (and does not enqueue) when the uploaded zip exceeds maxBytes", async () => {
    const begin = await call("import_begin", {});
    const jobId = (begin.structuredContent as any).jobId;
    await fake.vault.putObject("imports", `${jobId}.zip`, Buffer.from("x"), "application/zip");
    const realHeadObject = fake.vault.headObject.bind(fake.vault);
    fake.vault.headObject = (async (kind: "vault" | "imports" | "exports", name: string) =>
      name === `${jobId}.zip` ? { size: MAX_ZIP_BYTES + 1, etag: "big" } : realHeadObject(kind, name)) as typeof fake.vault.headObject;
    const r = await call("import_commit", { job_id: jobId });
    expect(r.structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    const job = await fake.tenants.getJob("tenant-1", jobId);
    expect(job?.status).toBe("failed");
    expect(job?.error).toBeTruthy();
    expect(fake.jobs.messages).toHaveLength(0);
  });

  it("export_begin writes a queued row scoped to the resolved vault and enqueues an export message", async () => {
    const r = await call("export_begin", {});
    expect(r.isError).toBeUndefined();
    const sc = r.structuredContent as any;
    expect(sc.status).toBe("queued");
    const job = await fake.tenants.getJob("tenant-1", sc.jobId);
    expect(job).toMatchObject({ status: "queued", type: "export", vaultId: "vault-1" });
    expect(fake.jobs.messages).toEqual([{ tenantId: "tenant-1", vaultId: "vault-1", jobId: sc.jobId, type: "export" }]);
  });

  it("get_job_status is JOB_NOT_FOUND for an unknown job id, and INVALID_ARGUMENT for a malformed one", async () => {
    expect((await call("get_job_status", { job_id: "20261003T140000Z-0000aaaa" })).structuredContent).toMatchObject({ code: "JOB_NOT_FOUND" });
    expect((await call("get_job_status", { job_id: "nope" })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("get_job_status carries downloadUrl/expiresAt only once a done export", async () => {
    const begin = await call("export_begin", {});
    const jobId = (begin.structuredContent as any).jobId;

    const queued = await call("get_job_status", { job_id: jobId });
    expect(queued.isError).toBeUndefined();
    expect((queued.structuredContent as any).downloadUrl).toBeUndefined();
    expect((queued.structuredContent as any).status).toBe("queued");

    await fake.tenants.updateJob("tenant-1", jobId, {
      status: "done",
      counts: { files: 3, notes: 2, attachments: 1, skipped: 0, bytes: 100 },
    });
    const done = await call("get_job_status", { job_id: jobId });
    const sc = done.structuredContent as any;
    expect(sc.status).toBe("done");
    expect(sc.downloadUrl).toMatch(/^https:\/\/fake-s3\.test\/exports\//);
    expect(typeof sc.expiresAt).toBe("string");
  });

  it("get_job_status never carries downloadUrl for a done import", async () => {
    const begin = await call("import_begin", {});
    const jobId = (begin.structuredContent as any).jobId;
    await fake.tenants.updateJob("tenant-1", jobId, { status: "done", counts: { files: 1, notes: 1, attachments: 0, skipped: 0, bytes: 10 } });
    const r = await call("get_job_status", { job_id: jobId });
    expect((r.structuredContent as any).downloadUrl).toBeUndefined();
  });

  it("list_jobs lists newest first and defaults to a limit of 10", async () => {
    for (let i = 0; i < 3; i++) await call("export_begin", {});
    const r = await call("list_jobs", {});
    const jobs = (r.structuredContent as any).jobs as Array<{ jobId: string }>;
    expect(jobs).toHaveLength(3);
    const ids = jobs.map((j) => j.jobId);
    expect(ids).toEqual([...ids].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0)));
  });

  it("list_jobs lists every vault's jobs when vault is omitted, and filters when it is given", async () => {
    fake.tenants.setVault("tenant-1", { vaultId: "vault-2", name: "Work", createdAt: "2026-10-02T00:00:00.000Z", updatedAt: "2026-10-02T00:00:00.000Z" });
    resetEntitlementsCache();
    await call("export_begin", { vault: "vault-1" });
    await call("export_begin", { vault: "vault-2" });

    const all = (await call("list_jobs", {})).structuredContent as { jobs: unknown[] };
    expect(all.jobs).toHaveLength(2);

    const onlyWork = (await call("list_jobs", { vault: "vault-2" })).structuredContent as { jobs: Array<{ vaultId: string }> };
    expect(onlyWork.jobs).toHaveLength(1);
    expect(onlyWork.jobs[0]!.vaultId).toBe("vault-2");
  });

  it("list_jobs rejects a limit outside 1..50", async () => {
    expect((await call("list_jobs", { limit: 0 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    expect((await call("list_jobs", { limit: 51 })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
  });

  it("meters each of the five job tools as one agent operation", async () => {
    const month = monthKey(new Date());
    const before = (await fake.tenants.getUsage("tenant-1", month)).agentOperations;
    const begin = await call("import_begin", {});
    const jobId = (begin.structuredContent as any).jobId;
    await fake.vault.putObject("imports", `${jobId}.zip`, Buffer.from("x"), "application/zip");
    await call("import_commit", { job_id: jobId });
    await call("export_begin", {});
    await call("get_job_status", { job_id: jobId });
    await call("list_jobs", {});
    expect((await fake.tenants.getUsage("tenant-1", month)).agentOperations).toBe(before + 5);
  });
});

// ---------------------------------------------------------------------------
// Partial edits (append_note, edit_note), who wrote a note, and the delete and
// move fixes that came out of bulk-edit scenarios: a large note is
// risky to resend whole, and a delete or move of a missing path must not
// report success.
// ---------------------------------------------------------------------------
describe("mcp tools: partial edits, attribution, delete and move", () => {
  const LOG = ["---", "title: Log", "---", "# Log", "", "## Monday", "- first", "", "## Tuesday", "- second", ""].join("\n");
  let fake: FakeDeps;

  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example";
    resetVaultViewCache();
    resetEntitlementsCache();
    fake = createFakeDeps({ "Log/2026-11.md": LOG, "Tasks/A.md": "# A\n\n- [ ] one\n" });
  });

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { client } = await connectedClient(fake.deps);
    return client.callTool({ name, arguments: args });
  };
  const content = async (path: string) => (await fake.vault.read(path))?.content;

  describe("append_note", () => {
    it("adds text at the end without the caller sending the note", async () => {
      const r = await call("append_note", { path: "Log/2026-11.md", text: "- third" });
      expect(r.isError).toBeFalsy();
      expect(await content("Log/2026-11.md")).toBe(`${LOG}- third\n`);
      expect(r.structuredContent).toMatchObject({
        path: "Log/2026-11.md",
        etag: (await fake.vault.read("Log/2026-11.md"))!.etag,
        created: false,
        index: { status: "queued" },
      });
    });

    it("adds text at the end of one heading's section", async () => {
      await call("append_note", { path: "Log/2026-11.md", text: "- added", heading: "Monday" });
      expect(await content("Log/2026-11.md")).toContain("## Monday\n- first\n- added\n\n## Tuesday\n");
    });

    it("names the headings that exist when the heading is not found", async () => {
      const r = await call("append_note", { path: "Log/2026-11.md", text: "x", heading: "Friday" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "HEADING_NOT_FOUND", availableHeadings: ["Log", "Monday", "Tuesday"] });
      expect(await content("Log/2026-11.md")).toBe(LOG);
    });

    it("creates a note that does not exist yet, but not when a heading is asked for", async () => {
      const r = await call("append_note", { path: "Log/2026-12.md", text: "- first entry" });
      expect(r.structuredContent).toMatchObject({ created: true });
      expect(await content("Log/2026-12.md")).toBe("- first entry\n");
      const missing = await call("append_note", { path: "Log/2027-01.md", text: "x", heading: "Monday" });
      expect(missing.structuredContent).toMatchObject({ code: "NOT_FOUND" });
      expect(await fake.vault.exists("Log/2027-01.md")).toBe(false);
    });

    it("keeps both entries when another client writes between the read and the write", async () => {
      const realRead = fake.vault.read.bind(fake.vault);
      let reads = 0;
      fake.vault.read = async (path: string) => {
        const file = await realRead(path);
        if (reads++ === 0 && file) await fake.vault.write(path, `${file.content}- theirs\n`);
        return file;
      };
      const r = await call("append_note", { path: "Log/2026-11.md", text: "- mine" });
      expect(r.isError).toBeFalsy();
      expect(await content("Log/2026-11.md")).toBe(`${LOG}- theirs\n- mine\n`);
    });

    it("refuses instead of retrying when the caller pinned an etag that is now stale", async () => {
      const r = await call("append_note", { path: "Log/2026-11.md", text: "- mine", if_match: "stale" });
      expect(r.structuredContent).toMatchObject({ code: "ETAG_CONFLICT" });
      expect(await content("Log/2026-11.md")).toBe(LOG);
    });

    it("refuses a non-Markdown path and empty text", async () => {
      expect((await call("append_note", { path: "Log/a.png", text: "x" })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await call("append_note", { path: "Log/2026-11.md", text: " \n" })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
    });
  });

  describe("edit_note", () => {
    it("replaces a passage that occurs once", async () => {
      const r = await call("edit_note", { path: "Log/2026-11.md", old_text: "- first", new_text: "- first (done)" });
      expect(r.structuredContent).toMatchObject({ path: "Log/2026-11.md", replacements: 1, etag: expect.any(String), index: { status: "queued" } });
      expect(await content("Log/2026-11.md")).toBe(LOG.replace("- first", "- first (done)"));
    });

    it("refuses a passage that is missing or ambiguous, with the match count", async () => {
      let r = await call("edit_note", { path: "Log/2026-11.md", old_text: "- nowhere", new_text: "x" });
      expect(r.structuredContent).toMatchObject({ code: "EDIT_MISMATCH", matches: 0 });
      r = await call("edit_note", { path: "Log/2026-11.md", old_text: "## ", new_text: "### " });
      expect(r.structuredContent).toMatchObject({ code: "EDIT_MISMATCH", matches: 2 });
      expect(await content("Log/2026-11.md")).toBe(LOG);
    });

    it("replaces every occurrence with replace_all", async () => {
      const r = await call("edit_note", { path: "Log/2026-11.md", old_text: "## ", new_text: "### ", replace_all: true });
      expect(r.structuredContent).toMatchObject({ replacements: 2 });
      expect(await content("Log/2026-11.md")).toContain("### Monday");
    });

    it("NOT_FOUND for a missing note and ETAG_CONFLICT for a stale if_match", async () => {
      expect((await call("edit_note", { path: "Nope.md", old_text: "a", new_text: "b" })).structuredContent).toMatchObject({ code: "NOT_FOUND" });
      const r = await call("edit_note", { path: "Log/2026-11.md", old_text: "- first", new_text: "x", if_match: "stale" });
      expect(r.structuredContent).toMatchObject({ code: "ETAG_CONFLICT" });
    });
  });

  describe("who wrote a note", () => {
    const writtenBy = async (path: string) => ((await call("read_note", { path })).structuredContent as { writtenBy: string | null }).writtenBy;

    it("is null for a note no client has written through the server", async () => {
      expect(await writtenBy("Log/2026-11.md")).toBeNull();
    });

    it("is the client id after write_note, append_note, edit_note and complete_task", async () => {
      await call("write_note", { path: "W.md", content: "# W\n" });
      expect(await writtenBy("W.md")).toBe("test-client");
      await call("append_note", { path: "Log/2026-11.md", text: "- third" });
      expect(await writtenBy("Log/2026-11.md")).toBe("test-client");
      await call("append_note", { path: "New.md", text: "- first" });
      expect(await writtenBy("New.md")).toBe("test-client");
      fake.vault.setMetadata("Log/2026-11.md", {});
      await call("edit_note", { path: "Log/2026-11.md", old_text: "- first", new_text: "- 1st" });
      expect(await writtenBy("Log/2026-11.md")).toBe("test-client");
      await call("complete_task", { path: "Tasks/A.md", line: 3 });
      expect(await writtenBy("Tasks/A.md")).toBe("test-client");
    });

    it("is stored next to source_modified, not instead of it", async () => {
      await call("write_note", { path: "S.md", content: "# S\n", source_modified: "2025-05-05T05:05:05.000Z" });
      expect((await call("read_note", { path: "S.md" })).structuredContent).toMatchObject({
        sourceModified: "2025-05-05T05:05:05.000Z",
        writtenBy: "test-client",
      });
    });
  });

  describe("delete_note and move_note on a missing path", () => {
    it("delete_note reports NOT_FOUND instead of deleted: true", async () => {
      const r = await call("delete_note", { path: "Log/typo.md" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "NOT_FOUND", path: "Log/typo.md" });
    });

    it("move_note reports NOT_FOUND when the source does not exist", async () => {
      const r = await call("move_note", { from: "Log/typo.md", to: "Log/other.md" });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toMatchObject({ code: "NOT_FOUND", path: "Log/typo.md" });
    });
  });

  describe("move_note on attachments", () => {
    it("moves an attachment and refreshes the attachment listing", async () => {
      await fake.vault.putObject("vault", "Files/map.png", Buffer.from("png"), "image/png");
      await call("list_attachments", {});
      const r = await call("move_note", { from: "Files/map.png", to: "Trips/map.png" });
      expect(r.isError).toBeFalsy();
      expect(r.structuredContent).toMatchObject({ from: "Files/map.png", to: "Trips/map.png" });
      expect(await fake.vault.headObject("vault", "Files/map.png")).toBeNull();
      expect(await fake.vault.headObject("vault", "Trips/map.png")).not.toBeNull();
      const listed = (await call("list_attachments", {})).structuredContent as { attachments: Array<{ path: string }> };
      expect(listed.attachments.map((a) => a.path)).toEqual(["Trips/map.png"]);
    });

    it("refuses to turn a note into an attachment or the reverse", async () => {
      await fake.vault.putObject("vault", "Files/map.png", Buffer.from("png"), "image/png");
      expect((await call("move_note", { from: "Files/map.png", to: "Files/map.md" })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect((await call("move_note", { from: "Tasks/A.md", to: "Tasks/A.txt" })).structuredContent).toMatchObject({ code: "INVALID_ARGUMENT" });
      expect(await fake.vault.exists("Tasks/A.md")).toBe(true);
    });
  });

  it("meters append_note and edit_note as write operations", async () => {
    fake.tenants.setTenant("tenant-1", { plan: "free", unmetered: false });
    await call("append_note", { path: "Log/2026-11.md", text: "- third" });
    await call("edit_note", { path: "Log/2026-11.md", old_text: "- third", new_text: "- 3rd" });
    expect((await fake.tenants.getUsage("tenant-1", monthKey(new Date()))).agentOperations).toBe(2);
  });
});
