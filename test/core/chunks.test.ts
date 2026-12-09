import { describe, expect, it } from "vitest";
import { parseNote } from "../../src/core/obsidian.js";
import { chunkNote, chunkId, hashChunk } from "../../src/core/chunks.js";

describe("chunkNote", () => {
  const text = `---
title: Thornrail
---
Preamble text before any heading, long enough to stand on its own as a chunk without merging.

## A

Section A body, with enough words in it to clear the forty character merge threshold easily.

## B

Section B body, with enough words in it to clear the forty character merge threshold easily.

## A

Second section A body (duplicate heading), also long enough to clear the merge threshold.
`;
  const note = parseNote("Projects/Thornrail.md", text);
  const chunks = chunkNote(note);

  it("gives the preamble a null heading and headingPath equal to the title", () => {
    expect(chunks[0].heading).toBeNull();
    expect(chunks[0].headingPath).toBe("Thornrail");
    expect(chunks[0].ordinal).toBe(0);
  });

  it("builds headingPath as Title > Heading for top-level sections", () => {
    const a = chunks.find((c) => c.heading === "A" && c.text.includes("Section A body"));
    const b = chunks.find((c) => c.heading === "B");
    expect(a?.headingPath).toBe("Thornrail > A");
    expect(b?.headingPath).toBe("Thornrail > B");
  });

  it("increments ordinal for repeated headingPaths", () => {
    const asWithPath = chunks.filter((c) => c.headingPath === "Thornrail > A");
    expect(asWithPath).toHaveLength(2);
    const ordinals = asWithPath.map((c) => c.ordinal).sort();
    expect(ordinals).toEqual([0, 1]);
  });

  it("produces the expected headingPath/ordinal sequence", () => {
    const seq = chunks.map((c) => ({ headingPath: c.headingPath, ordinal: c.ordinal }));
    expect(seq).toEqual([
      { headingPath: "Thornrail", ordinal: 0 },
      { headingPath: "Thornrail > A", ordinal: 0 },
      { headingPath: "Thornrail > B", ordinal: 0 },
      { headingPath: "Thornrail > A", ordinal: 1 },
    ]);
  });

  it("includes the heading line in the section text", () => {
    const b = chunks.find((c) => c.headingPath === "Thornrail > B");
    expect(b?.text).toContain("## B");
    expect(b?.text).toContain("Section B body,");
  });

  it("hashes each chunk with the sha256: prefix", () => {
    for (const c of chunks) {
      expect(c.hash).toBe(hashChunk(c.text));
      expect(c.hash.startsWith("sha256:")).toBe(true);
    }
  });

  it("stamps every chunk with the note's path", () => {
    for (const c of chunks) {
      expect(c.path).toBe("Projects/Thornrail.md");
    }
  });
});

describe("chunkNote nested headings", () => {
  it("joins title, H2 and H3 into headingPath with ' > '", () => {
    const text = `Preamble text long enough to stand on its own as a chunk.

## Swarm

### Profiling

Deep section text that is long enough to stand on its own as a chunk.
`;
    const note = parseNote("Projects/Thornrail.md", text); // no frontmatter -> title = stem
    const chunks = chunkNote(note);
    const profiling = chunks.find((c) => c.heading === "Profiling");
    expect(profiling?.headingPath).toBe("Thornrail > Swarm > Profiling");
  });
});

describe("chunkNote splitting long sections", () => {
  it("splits a section over maxChars into at least 4 chunks at blank lines", () => {
    const paragraph = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ".repeat(60); // ~3480 chars
    const paragraphs = Array.from({ length: 8 }, () => paragraph).join("\n\n"); // ~28000 chars total, 8 paragraphs
    const text = `---\ntitle: Big\n---\n## Long\n\n${paragraphs}\n`;
    const note = parseNote("Big.md", text);
    const chunks = chunkNote(note);
    const longChunks = chunks.filter((c) => c.headingPath === "Big > Long");
    expect(longChunks.length).toBeGreaterThanOrEqual(4);
    for (const c of longChunks) {
      expect(c.text.length).toBeLessThanOrEqual(6000);
    }
  });
});

describe("chunkNote merging short sections", () => {
  it("merges a section under 40 chars into the previous chunk", () => {
    const text = `---\ntitle: Merge\n---\nPreamble.\n\n## Real section\n\nThis is a proper section with real content that is long enough on its own.\n\n## tiny\n\nshort\n`;
    const note = parseNote("Merge.md", text);
    const chunks = chunkNote(note);
    // The "tiny" heading's short section should not stand alone; it should
    // be merged into the previous chunk (the "Real section" chunk).
    const tinyStandalone = chunks.find((c) => c.headingPath === "Merge > tiny");
    expect(tinyStandalone).toBeUndefined();
    const merged = chunks.find((c) => c.headingPath === "Merge > Real section");
    expect(merged?.text).toContain("## tiny");
    expect(merged?.text).toContain("short");
  });
});

describe("chunkId", () => {
  it("is stable across two calls with the same inputs", () => {
    const id1 = chunkId("Projects/Thornrail.md", "Thornrail > A", 0);
    const id2 = chunkId("Projects/Thornrail.md", "Thornrail > A", 0);
    expect(id1).toBe(id2);
  });

  it("starts with c_", () => {
    expect(chunkId("a.md", "A", 0).startsWith("c_")).toBe(true);
  });

  it("changes when headingPath changes", () => {
    const id1 = chunkId("Projects/Thornrail.md", "Thornrail > A", 0);
    const id2 = chunkId("Projects/Thornrail.md", "Thornrail > B", 0);
    expect(id1).not.toBe(id2);
  });

  it("changes when ordinal changes", () => {
    const id1 = chunkId("Projects/Thornrail.md", "Thornrail > A", 0);
    const id2 = chunkId("Projects/Thornrail.md", "Thornrail > A", 1);
    expect(id1).not.toBe(id2);
  });
});

describe("hashChunk", () => {
  it("is deterministic and prefixed", () => {
    expect(hashChunk("hello")).toBe(hashChunk("hello"));
    expect(hashChunk("hello")).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("differs for different text", () => {
    expect(hashChunk("hello")).not.toBe(hashChunk("world"));
  });
});

describe("chunkNote empty sections", () => {
  it("never emits a chunk with empty text (a note that starts with a heading has no preamble chunk)", () => {
    const note = parseNote(
      "Areas/Empty Preamble.md",
      "---\ntitle: Empty Preamble\n---\n\n## First\n\nSome body text that is long enough to be its own chunk.\n\n## Second\n\n",
    );
    const chunks = chunkNote(note);
    expect(chunks.length).toBeGreaterThan(0);
    for (const c of chunks) expect(c.text.trim().length).toBeGreaterThan(0);
    expect(chunks[0].heading).toBe("First");
  });
});

describe("chunkNote oversized paragraphs (I5)", () => {
  it("hard-splits a single paragraph with no blank lines or newlines at a fixed length", () => {
    const blob = "x".repeat(20_000); // e.g. minified JSON: no line breaks, no sentences
    const note = parseNote("Logs/blob.md", `---\ntitle: Blob\n---\n${blob}\n`);
    const chunks = chunkNote(note, { maxChars: 6000 });
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(6000);
    expect(chunks.map((c) => c.text).join("").replace(/\s/g, "")).toBe(blob);
    // Deterministic, distinct ids for the pieces.
    expect(new Set(chunks.map((c) => c.id)).size).toBe(chunks.length);
  });

  it("prefers line breaks inside a long paragraph (a pasted log)", () => {
    const lines = Array.from({ length: 400 }, (_, i) => `2026-09-30T00:00:${String(i).padStart(3, "0")} INFO line ${i}`);
    const note = parseNote("Logs/log.md", lines.join("\n"));
    const chunks = chunkNote(note, { maxChars: 2000 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(2000);
      // Each piece ends at a line boundary (or is the final piece).
      expect(c === chunks[chunks.length - 1] || c.text.endsWith("\n")).toBe(true);
    }
  });

  it("falls back to sentence boundaries when a paragraph has no line breaks", () => {
    const sentence = "This sentence is part of one very long paragraph without breaks. ";
    const para = sentence.repeat(200);
    const note = parseNote("a.md", para);
    const chunks = chunkNote(note, { maxChars: 1000 });
    expect(chunks.length).toBeGreaterThan(1);
    for (const c of chunks.slice(0, -1)) {
      expect(c.text.length).toBeLessThanOrEqual(1000);
      expect(c.text.endsWith(". ")).toBe(true);
    }
  });

  it("keeps packing normal paragraphs and splits the oversized one around them", () => {
    const text = `Intro paragraph that is long enough to be a chunk by itself here.\n\n${"y".repeat(2500)}\n\nOutro paragraph that is long enough to be a chunk by itself too.`;
    const chunks = chunkNote(parseNote("a.md", text), { maxChars: 1000 });
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(1000);
    expect(chunks[0].text.startsWith("Intro paragraph")).toBe(true);
    expect(chunks.at(-1)?.text.endsWith("chunk by itself too.")).toBe(true);
  });
});
