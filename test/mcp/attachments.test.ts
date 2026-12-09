import { describe, expect, it } from "vitest";
import { isMarkdownPath, resolveAttachmentPath, validateContentType } from "../../src/mcp/attachments.js";

describe("isMarkdownPath", () => {
  it("matches .md case-insensitively", () => {
    expect(isMarkdownPath("Notes/a.md")).toBe(true);
    expect(isMarkdownPath("Notes/a.MD")).toBe(true);
    expect(isMarkdownPath("Notes/a.Md")).toBe(true);
    expect(isMarkdownPath("Notes/a.png")).toBe(false);
    expect(isMarkdownPath("Notes/a.md.png")).toBe(false);
  });
});

describe("validateContentType", () => {
  it("accepts type/subtype and rejects anything else", () => {
    expect(validateContentType("image/png")).toBe(true);
    expect(validateContentType("application/octet-stream")).toBe(true);
    expect(validateContentType("x-custom+type/sub.type-1")).toBe(true);
    expect(validateContentType("image")).toBe(false);
    expect(validateContentType("image/")).toBe(false);
    expect(validateContentType("/png")).toBe(false);
    expect(validateContentType("text/plain; charset=utf-8")).toBe(false);
    expect(validateContentType("image/png ")).toBe(false);
  });
});

describe("resolveAttachmentPath", () => {
  it("resolves an exact path first, even when it would also match by basename elsewhere", () => {
    const candidates = ["Trips/photo.png", "Archive/photo.png"];
    expect(resolveAttachmentPath(candidates, "Archive/photo.png")).toBe("Archive/photo.png");
  });

  it("returns null for a folder-qualified path that is not an exact match (no basename fallback across folders)", () => {
    const candidates = ["Trips/photo.png"];
    expect(resolveAttachmentPath(candidates, "Other/photo.png")).toBeNull();
  });

  it("returns null when nothing matches", () => {
    expect(resolveAttachmentPath(["Trips/photo.png"], "missing.png")).toBeNull();
  });

  it("resolves a unique bare basename regardless of folder", () => {
    expect(resolveAttachmentPath(["Trips/photo.png"], "photo.png")).toBe("Trips/photo.png");
  });

  it("prefers the match in `from`'s folder among several same-basename candidates", () => {
    const candidates = ["Trips/photo.png", "Archive/photo.png"];
    expect(resolveAttachmentPath(candidates, "photo.png", "Trips/Rome.md")).toBe("Trips/photo.png");
    expect(resolveAttachmentPath(candidates, "photo.png", "Archive/Rome.md")).toBe("Archive/photo.png");
  });

  it("falls back to the shortest path when `from`'s folder has no match", () => {
    const candidates = ["Archive/Deep/Nested/photo.png", "Misc/photo.png"];
    expect(resolveAttachmentPath(candidates, "photo.png", "Trips/Rome.md")).toBe("Misc/photo.png");
  });

  it("falls back to alphabetical when candidates tie on shortest length", () => {
    const candidates = ["Zeta/photo.png", "Beta/photo.png"];
    expect(resolveAttachmentPath(candidates, "photo.png", "Trips/Rome.md")).toBe("Beta/photo.png");
  });

  it("resolves a bare basename with no `from` given by shortest path, then alphabetical", () => {
    const candidates = ["Archive/Deep/Nested/photo.png", "Misc/photo.png"];
    expect(resolveAttachmentPath(candidates, "photo.png")).toBe("Misc/photo.png");
  });

  it("basename matching is case-sensitive", () => {
    expect(resolveAttachmentPath(["Trips/Photo.png"], "photo.png")).toBeNull();
  });
});
