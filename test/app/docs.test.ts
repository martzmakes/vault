import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildWeb } from "../../scripts/build-web.js";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/instructions.js";

const TOOL_IDS = [
  "list_directory", "list_notes", "list_tasks", "complete_task", "read_note", "write_note", "delete_note", "move_note",
  "search_text", "semantic_search", "get_backlinks", "get_outgoing_links", "get_index_status", "get_related_notes",
  "list_tags", "list_clients", "get_usage", "list_vaults", "create_vault",
  "import_begin", "import_commit", "export_begin", "get_job_status", "list_jobs",
  "list_attachments", "get_attachment_url", "read_attachment", "begin_attachment_upload", "write_attachment", "delete_attachment",
];

describe("docs page, llms.txt and icon", () => {
  let outDir: string | undefined;
  afterEach(() => {
    if (outDir) rmSync(outDir, { recursive: true, force: true });
    outDir = undefined;
  });

  it("builds /docs/, /llms.txt and /icon-512.svg from one content module", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-docs-"));
    await buildWeb({ outDir, host: "vault.example", site: { supportEmail: "support@example.com" } });

    const html = readFileSync(path.join(outDir, "docs/index.html"), "utf8");
    expect(html).toContain("https://vault.example/mcp");
    expect(html).toContain("2026-07-28");
    for (const id of TOOL_IDS) expect(html).toContain(id);
    expect(html).toContain('id="support"');
    expect(html).toContain('<a href="mailto:support@example.com">support@example.com</a>');
    expect((html.match(/data-testid="example-prompt"/g) ?? []).length).toBe(10);
    expect(html).toContain('id="theme-boot"');
    expect(html).not.toMatch(/src="http/);
    expect(html).toContain('href="/llms.txt"');
    expect(html).toContain("mcp:read");
    expect(html).toContain("60 operations");
    expect(html).toContain("10,000");
    expect(html).toContain("50,000");
    // Events section: the three methods, the one event, and the spec link.
    expect(html).toContain('id="events"');
    for (const m of ["events/list", "events/subscribe", "events/unsubscribe", "note.changed"]) {
      expect(html).toContain(m);
    }
    expect(html).toContain('href="https://developers.openai.com/plugins/build/mcp-events"');

    const llms = readFileSync(path.join(outDir, "llms.txt"), "utf8");
    expect(llms.startsWith("# Vault")).toBe(true);
    expect(llms).toContain("https://vault.example/mcp");
    for (const id of TOOL_IDS) expect(llms).toContain(id);
    expect(llms).toContain(SERVER_INSTRUCTIONS);
    expect(llms).toContain("## Events");
    expect(llms).toContain("note.changed");
    expect(llms).toContain("https://developers.openai.com/plugins/build/mcp-events");
    expect(llms).not.toMatch(/<[a-z]+>|&amp;|\r/);
    // Served as text/plain with no charset, so it must be pure ASCII.
    expect(llms).toMatch(/^[\x00-\x7F]*$/);

    const icon = readFileSync(path.join(outDir, "icon-512.svg"), "utf8");
    expect(icon).toContain('width="512"');
    expect(icon).toContain('height="512"');
    expect(icon.length).toBeLessThan(1024);
    expect(existsSync(path.join(outDir, "index.html"))).toBe(true);
  });

  it("leaves the Support section out when the deployment sets no support address", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-docs-"));
    await buildWeb({ outDir, host: "vault.example" });
    const html = readFileSync(path.join(outDir, "docs/index.html"), "utf8");
    expect(html).not.toContain('id="support"');
    expect(html).not.toContain("mailto:");
    expect(html).toContain('id="prompts"');
  });

  it("links the docs from the landing nav and footer", async () => {
    outDir = mkdtempSync(path.join(tmpdir(), "vault-docs-"));
    await buildWeb({ outDir, host: "vault.example" });
    const landing = readFileSync(path.join(outDir, "index.html"), "utf8");
    expect((landing.match(/href="\/docs\/"/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });
});
