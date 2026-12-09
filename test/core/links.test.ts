import { describe, expect, it } from "vitest";
import { resolveLink, buildBacklinks } from "../../src/core/links.js";
import type { Graph, GraphNote, Link } from "../../src/core/types.js";

function note(overrides: Partial<GraphNote> & { path: string }): GraphNote {
  return {
    title: overrides.title ?? overrides.path,
    aliases: overrides.aliases ?? [],
    tags: overrides.tags ?? [],
    headings: overrides.headings ?? [],
    outlinks: overrides.outlinks ?? [],
    ...overrides,
  };
}

describe("resolveLink", () => {
  const notes: Record<string, GraphNote> = {
    "Resources/Godot.md": note({ path: "Resources/Godot.md", title: "Godot" }),
    "Projects/Thornrail.md": note({
      path: "Projects/Thornrail.md",
      title: "Thornrail",
      aliases: ["Train Defense"],
    }),
    "Projects/Sub/Widget.md": note({ path: "Projects/Sub/Widget.md", title: "Widget" }),
    "Other/Widget.md": note({ path: "Other/Widget.md", title: "Widget" }),
  };

  it("resolves an exact path with .md", () => {
    expect(resolveLink("Resources/Godot.md", notes)).toBe("Resources/Godot.md");
  });

  it("resolves an exact path without .md", () => {
    expect(resolveLink("Resources/Godot", notes)).toBe("Resources/Godot.md");
  });

  it("resolves a basename match", () => {
    expect(resolveLink("Godot", notes)).toBe("Resources/Godot.md");
  });

  it("resolves an alias, case-insensitively", () => {
    expect(resolveLink("Train Defense", notes)).toBe("Projects/Thornrail.md");
    expect(resolveLink("train defense", notes)).toBe("Projects/Thornrail.md");
  });

  it("picks the shortest path on an ambiguous basename match", () => {
    // "Other/Widget.md" (11 chars) is shorter than "Projects/Sub/Widget.md" (22 chars)
    expect(resolveLink("Widget", notes)).toBe("Other/Widget.md");
  });

  it("returns null for an unknown target", () => {
    expect(resolveLink("NoSuchNote", notes)).toBeNull();
  });
});

describe("resolveLink ambiguity tie-breaks", () => {
  const notes: Record<string, GraphNote> = {
    "Projects/Finishing.md": note({ path: "Projects/Finishing.md", title: "Finishing", headings: ["Schedule"] }),
    "Resources/Finishing.md": note({
      path: "Resources/Finishing.md",
      title: "Finishing",
      headings: ["Oils", "Wipe-on Poly", "Shellac"],
    }),
    "Projects/Walnut Coffee Table.md": note({ path: "Projects/Walnut Coffee Table.md", title: "Walnut Coffee Table" }),
    "Inbox/Today.md": note({ path: "Inbox/Today.md", title: "Today" }),
  };
  const from = "Projects/Walnut Coffee Table.md";

  it("prefers the candidate that has the linked heading over a same-folder one", () => {
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: "Wipe-on Poly" })).toBe("Resources/Finishing.md");
  });

  it("matches the heading case-insensitively, by slug, and as the last segment of a nested heading", () => {
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: "wipe-on poly" })).toBe("Resources/Finishing.md");
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: "wipe-on-poly" })).toBe("Resources/Finishing.md");
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: "Top#Wipe-on Poly" })).toBe(
      "Resources/Finishing.md",
    );
  });

  it("without a heading, prefers the candidate in the linking note's folder", () => {
    expect(resolveLink("Finishing", notes, { fromPath: from })).toBe("Projects/Finishing.md");
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: null })).toBe("Projects/Finishing.md");
  });

  it("falls back to same folder when no candidate has the heading, or the link is a block ref", () => {
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: "Nope" })).toBe("Projects/Finishing.md");
    expect(resolveLink("Finishing", notes, { fromPath: from, heading: "^abc123" })).toBe("Projects/Finishing.md");
  });

  it("with no same-folder candidate, picks the shortest path, then alphabetical", () => {
    expect(resolveLink("Finishing", notes, { fromPath: "Inbox/Today.md" })).toBe("Projects/Finishing.md");
    const equalLength: Record<string, GraphNote> = {
      "B/Note.md": note({ path: "B/Note.md" }),
      "A/Note.md": note({ path: "A/Note.md" }),
    };
    expect(resolveLink("Note", equalLength)).toBe("A/Note.md");
  });

  it("applies the same-folder preference to alias matches", () => {
    const aliased: Record<string, GraphNote> = {
      "A/One.md": note({ path: "A/One.md", aliases: ["Shared"] }),
      "Deeper/B/Two.md": note({ path: "Deeper/B/Two.md", aliases: ["Shared"] }),
    };
    expect(resolveLink("Shared", aliased)).toBe("A/One.md");
    expect(resolveLink("Shared", aliased, { fromPath: "Deeper/B/Other.md" })).toBe("Deeper/B/Two.md");
  });
});

describe("buildBacklinks", () => {
  it("inverts resolved outlinks across a 3-note graph, sorted and deduped", () => {
    const link = (target: string, resolved: string | null): Link => ({
      target,
      heading: null,
      alias: null,
      embed: false,
      resolved,
    });

    const graph: Graph = {
      version: 1,
      notes: {
        "A.md": note({
          path: "A.md",
          title: "A",
          outlinks: [link("B", "B.md"), link("C", "C.md")],
        }),
        "B.md": note({
          path: "B.md",
          title: "B",
          outlinks: [link("C", "C.md")],
        }),
        "C.md": note({ path: "C.md", title: "C", outlinks: [] }),
      },
    };

    const backlinks = buildBacklinks(graph);
    expect(backlinks["B.md"]).toEqual(["A.md"]);
    expect(backlinks["C.md"]).toEqual(["A.md", "B.md"]);
    expect(backlinks["A.md"] ?? []).toEqual([]);
  });

  it("dedupes repeated links from the same note", () => {
    const link = (target: string, resolved: string | null): Link => ({
      target,
      heading: null,
      alias: null,
      embed: false,
      resolved,
    });

    const graph: Graph = {
      version: 1,
      notes: {
        "A.md": note({
          path: "A.md",
          title: "A",
          outlinks: [link("B", "B.md"), link("B", "B.md")],
        }),
        "B.md": note({ path: "B.md", title: "B", outlinks: [] }),
      },
    };

    const backlinks = buildBacklinks(graph);
    expect(backlinks["B.md"]).toEqual(["A.md"]);
  });

  it("ignores unresolved outlinks", () => {
    const link = (target: string, resolved: string | null): Link => ({
      target,
      heading: null,
      alias: null,
      embed: false,
      resolved,
    });

    const graph: Graph = {
      version: 1,
      notes: {
        "A.md": note({ path: "A.md", title: "A", outlinks: [link("Nowhere", null)] }),
      },
    };

    const backlinks = buildBacklinks(graph);
    expect(Object.values(backlinks).flat()).toEqual([]);
  });
});
