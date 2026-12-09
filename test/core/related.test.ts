import { describe, expect, it } from "vitest";
import { relatedNotes } from "../../src/core/related.js";
import type { Graph, Link } from "../../src/core/types.js";

function link(target: string, resolved: string | null): Link {
  return { target, heading: null, alias: null, embed: false, resolved };
}

function graphFixture(): Graph {
  return {
    version: 1,
    notes: {
      "a.md": {
        path: "a.md",
        title: "A",
        aliases: [],
        tags: ["x", "y"],
        headings: [],
        // a.md links to b.md, and (harmlessly) to itself.
        outlinks: [link("b", "b.md"), link("a", "a.md")],
      },
      "b.md": {
        path: "b.md",
        title: "B",
        aliases: [],
        tags: ["x"],
        headings: [],
        outlinks: [],
      },
      "c.md": {
        path: "c.md",
        title: "C",
        aliases: [],
        tags: ["y"],
        headings: [],
        // c.md links to a.md (incoming link relative to a.md).
        outlinks: [link("a", "a.md")],
      },
      "d.md": {
        path: "d.md",
        title: "D",
        aliases: [],
        tags: [],
        headings: [],
        outlinks: [],
      },
    },
  };
}

// backlinks[path] = paths whose outlinks resolve to `path`.
function backlinksFixture(): Record<string, string[]> {
  return {
    "a.md": ["c.md"],
    "b.md": ["a.md"],
  };
}

describe("relatedNotes", () => {
  it("scores outgoing links, incoming links, shared tags, and vector similarity", () => {
    const results = relatedNotes(
      "a.md",
      graphFixture(),
      backlinksFixture(),
      [
        { path: "d.md", score: 0.8 },
        { path: "a.md", score: 0.99 }, // must never surface the source note itself
      ],
      10,
    );

    const byPath = new Map(results.map((r) => [r.path, r]));

    // b.md: a.md -> b.md outgoing link (3) + shared tag "x" (1) = 4
    expect(byPath.get("b.md")).toMatchObject({ score: 4 });
    expect(byPath.get("b.md")?.reasons).toContain("link");
    expect(byPath.get("b.md")?.reasons).toContain("tag:x");

    // c.md: c.md -> a.md incoming link (3) + shared tag "y" (1) = 4
    expect(byPath.get("c.md")).toMatchObject({ score: 4 });
    expect(byPath.get("c.md")?.reasons).toContain("link");
    expect(byPath.get("c.md")?.reasons).toContain("tag:y");

    // d.md: vector neighbor only, 5 * 0.8 = 4
    expect(byPath.get("d.md")).toMatchObject({ score: 4 });
    expect(byPath.get("d.md")?.reasons).toContain("semantic");
  });

  it("never returns the source note itself", () => {
    const results = relatedNotes("a.md", graphFixture(), backlinksFixture(), [
      { path: "a.md", score: 1 },
    ]);
    expect(results.some((r) => r.path === "a.md")).toBe(false);
  });

  it("orders tied candidates by path", () => {
    const results = relatedNotes(
      "a.md",
      graphFixture(),
      backlinksFixture(),
      [{ path: "d.md", score: 0.8 }],
      10,
    );
    // b.md, c.md, and d.md all tie at score 4; alphabetical order breaks the tie.
    const tied = results.filter((r) => r.score === 4).map((r) => r.path);
    expect(tied).toEqual(["b.md", "c.md", "d.md"]);
  });

  it("respects the limit", () => {
    const results = relatedNotes(
      "a.md",
      graphFixture(),
      backlinksFixture(),
      [{ path: "d.md", score: 0.8 }],
      2,
    );
    expect(results).toHaveLength(2);
    expect(results.map((r) => r.path)).toEqual(["b.md", "c.md"]);
  });

  it("returns an empty array when nothing relates", () => {
    const results = relatedNotes(
      "d.md",
      graphFixture(),
      {},
      [],
      10,
    );
    expect(results).toEqual([]);
  });
});
