import { beforeEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { buildServer } from "../../src/mcp/server.js";
import { SERVER_INSTRUCTIONS } from "../../src/mcp/instructions.js";
import { resetVaultViewCache } from "../../src/mcp/vault-cache.js";
import { createFakeDeps } from "./fakes.js";
import type { AuthContext } from "../../src/core/types.js";

const ctx: AuthContext = { tenantId: "tenant-1", subject: "matt@example.com", scopes: ["mcp"], clientId: null };

async function connect() {
  const server = buildServer(ctx, createFakeDeps({ "A.md": "# A\n" }).deps);
  const [c, s] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([client.connect(c), server.connect(s)]);
  return client;
}

describe("server instructions and tool descriptions", () => {
  beforeEach(() => resetVaultViewCache());

  it("returns the instructions paragraph on initialize", async () => {
    const client = await connect();
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS.length).toBeGreaterThan(600);
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(1800);
    for (const must of [
      "list_notes",
      "search_text",
      "semantic_search",
      "write_note",
      "if_match",
      "complete_task",
      "append_note",
      "edit_note",
      "get_index_status",
      "url",
      "get_usage",
      "list_vaults",
      "vault",
      "import_begin",
      "export_begin",
      "get_job_status",
      "list_attachments",
      "get_attachment_url",
      "read_attachment",
      "write_attachment",
      "begin_attachment_upload",
    ]) {
      expect(SERVER_INSTRUCTIONS).toContain(must);
    }
  });

  it("gives every tool an intent-first description within 320 characters", async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.length).toBe(37);
    for (const t of tools) {
      expect((t.description ?? "").length, t.name).toBeGreaterThanOrEqual(20);
      expect((t.description ?? "").length, t.name).toBeLessThanOrEqual(320);
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
    expect(byName.list_directory).toBe(
      "Browse one folder: the subfolders and notes directly inside it. Use list_notes instead for a recursive, filtered or sorted listing of the whole vault.",
    );
    expect(byName.semantic_search).toBe(
      "Find passages by meaning when you don't know the exact words. Returns the best-matching note sections with excerpts, scores and URLs; answer from these excerpts (there is no generation tool). Reads from an index that may lag a write by up to a minute.",
    );
    expect(byName.write_note).toBe(
      "Create or overwrite a Markdown note at a path. Pass if_match with the etag you last read to avoid overwriting a concurrent edit (ETAG_CONFLICT otherwise). The file is saved immediately; search and links reflect it within about a minute (check with get_index_status).",
    );
    expect(byName.get_usage).toBe(
      "See how much of this month's agent allowance is left and when it resets: plan, agent operations and semantic searches used against their limits, and the per-minute rate limit. Never counts against any quota.",
    );
  });
});
