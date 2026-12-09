// Unit tests for app/viewer/live.ts: the OpenAI-extension payload shapes the
// viewer sends and the host results it parses (ADR 0012).
import { describe, expect, it } from "vitest";
import {
  askAboutNoteMessage,
  deepLinkPath,
  DEFAULT_VIEWER_SETTINGS,
  hostResourceMeta,
  openNoteModelContext,
  parseResourceWriteResult,
  resourceText,
  splitFrontmatter,
  viewerSettingsFrom,
} from "../../app/viewer/live.js";

const NOTE = { vault: "vault-1", path: "Projects/Roadmap.md", title: "Roadmap", etag: "abc123" };

describe("viewer live helpers", () => {
  it("openNoteModelContext: a visible titled+grouped attachment and an assistant-only instruction block", () => {
    const ctx = openNoteModelContext(NOTE);
    expect(ctx.content).toHaveLength(2);
    expect(ctx.content[0]).toMatchObject({
      type: "text",
      text: "Projects/Roadmap.md",
      _meta: { "openai/title": "Roadmap", "openai/group": { title: "Vault viewer" } },
    });
    expect(ctx.content[0]!.annotations).toBeUndefined();
    expect(ctx.content[1]!.annotations).toEqual({ audience: ["assistant"] });
    expect(ctx.content[1]!.text).toContain('write_note with path "Projects/Roadmap.md" and vault "vault-1" and if_match "abc123"');
    expect(ctx.structuredContent).toEqual({ vaultViewer: NOTE });
  });

  it("openNoteModelContext omits if_match when the etag is unknown", () => {
    expect(openNoteModelContext({ ...NOTE, etag: null }).content[1]!.text).not.toContain("if_match");
  });

  it("askAboutNoteMessage drafts into the active thread without sending", () => {
    expect(askAboutNoteMessage(NOTE)).toEqual({
      role: "user",
      content: [{ type: "text", text: "[[Projects/Roadmap.md]]", _meta: { "openai/title": "Roadmap" } }],
      _meta: { "openai/message": { target: "active", send: false } },
    });
  });

  it("viewerSettingsFrom maps wire values and falls back per field", () => {
    expect(viewerSettingsFrom({ live_updates: false, refresh_seconds: 10, share_open_note: false })).toEqual({
      liveUpdates: false,
      refreshSeconds: 10,
      shareOpenNote: false,
    });
    expect(viewerSettingsFrom({ refresh_seconds: 0, live_updates: "yes" })).toEqual(DEFAULT_VIEWER_SETTINGS);
    expect(viewerSettingsFrom(undefined)).toEqual(DEFAULT_VIEWER_SETTINGS);
  });

  it("splitFrontmatter separates a leading YAML block", () => {
    expect(splitFrontmatter("---\na: 1\n---\n# T\n")).toEqual({ frontmatter: "a: 1", body: "# T\n" });
    expect(splitFrontmatter("# T\n---\nx\n---\n")).toEqual({ frontmatter: null, body: "# T\n---\nx\n---\n" });
  });

  it("hostResourceMeta reads openai/resource etag and writable (default false)", () => {
    expect(hostResourceMeta({ _meta: { "openai/resource": { etag: "v1", writable: true } } })).toEqual({ etag: "v1", writable: true });
    expect(hostResourceMeta({ _meta: { "openai/resource": { etag: "" } } })).toEqual({ etag: null, writable: false });
    expect(hostResourceMeta({})).toEqual({ etag: null, writable: false });
  });

  it("resourceText accepts text or a UTF-8 base64 blob", () => {
    expect(resourceText({ text: "hi" })).toBe("hi");
    expect(resourceText({ blob: Buffer.from("héllo", "utf8").toString("base64") })).toBe("héllo");
    expect(resourceText(undefined)).toBe("");
  });

  it("parseResourceWriteResult accepts the three spec outcomes only", () => {
    expect(parseResourceWriteResult({ outcome: "saved", etag: "v2" })).toEqual({ outcome: "saved", etag: "v2" });
    expect(parseResourceWriteResult({ outcome: "conflict", etag: "v3" })).toEqual({ outcome: "conflict", etag: "v3" });
    expect(parseResourceWriteResult({ outcome: "too-large", maxBytes: 10 })).toEqual({ outcome: "too-large", maxBytes: 10 });
    expect(parseResourceWriteResult({ outcome: "saved" })).toBeNull();
    expect(parseResourceWriteResult(null)).toBeNull();
  });

  it("deepLinkPath reads ?path= from an app-relative URL", () => {
    expect(deepLinkPath({ url: "/?path=Projects%2FA%20B.md" })).toBe("Projects/A B.md");
    expect(deepLinkPath({ url: "/notes" })).toBeNull();
    expect(deepLinkPath(undefined)).toBeNull();
  });
});
