import { describe, expect, it } from "vitest";
import {
  buildLexicalIndex,
  loadLexical,
  removeNoteFromLexical,
  searchLexical,
  serializeLexical,
  upsertNoteInLexical,
  type LexicalNoteInput,
} from "../../src/core/lexical.js";

function fixtureNotes(): LexicalNoteInput[] {
  return [
    {
      path: "games/thornrail.md",
      title: "Thornrail",
      aliases: ["Thorn Rail", "Train Defense"],
      tags: ["game", "godot"],
      headings: ["Overview", "Swarm Performance"],
      body: "Thornrail is an 8-bit train-defense roguelike built in Godot 4.x. The next milestone is a swarm performance spike to test enemy AI at scale.",
    },
    {
      path: "games/notes.md",
      title: "Game Dev Notes",
      aliases: [],
      tags: ["game"],
      headings: ["Ideas"],
      body: "General notes about roguelike design patterns and difficulty curves.",
    },
    {
      path: "projects/mcpbuild.md",
      title: "MCPBuild",
      aliases: ["MCP Build"],
      tags: ["saas"],
      headings: ["Pricing"],
      body: "MCPBuild is a multi-tenant MCP hosting platform with per-project endpoints.",
    },
  ];
}

describe("buildLexicalIndex / searchLexical", () => {
  it("returns the matching note first for a plain term query", () => {
    const index = buildLexicalIndex(fixtureNotes());
    const results = searchLexical(index, "thornrail");
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]).toMatchObject({ path: "games/thornrail.md", title: "Thornrail" });
    expect(typeof results[0].score).toBe("number");
    expect(Array.isArray(results[0].terms)).toBe(true);
  });

  it("matches via alias field", () => {
    const index = buildLexicalIndex(fixtureNotes());
    const results = searchLexical(index, "Thorn Rail");
    expect(results[0]?.path).toBe("games/thornrail.md");
  });

  it("returns the phrase property and matching candidates for a quoted query", () => {
    const index = buildLexicalIndex(fixtureNotes());
    const results = searchLexical(index, '"swarm performance"');
    expect(results.phrase).toBe("swarm performance");
    expect(results.some((r) => r.path === "games/thornrail.md")).toBe(true);
    // The other two notes contain neither "swarm" nor "performance".
    expect(results.some((r) => r.path === "games/notes.md")).toBe(false);
    expect(results.some((r) => r.path === "projects/mcpbuild.md")).toBe(false);
  });

  it("survives a serialize/load round trip", () => {
    const index = buildLexicalIndex(fixtureNotes());
    const json = serializeLexical(index);
    expect(typeof json).toBe("string");
    const loaded = loadLexical(json);
    const results = searchLexical(loaded, "thornrail");
    expect(results[0]?.path).toBe("games/thornrail.md");
  });

  it("returns nothing after removal", () => {
    const index = buildLexicalIndex(fixtureNotes());
    removeNoteFromLexical(index, "games/thornrail.md");
    const results = searchLexical(index, "thornrail");
    expect(results.length).toBe(0);
  });

  it("removeNoteFromLexical on a path not in the index is a no-op", () => {
    const index = buildLexicalIndex(fixtureNotes());
    expect(() => removeNoteFromLexical(index, "does/not-exist.md")).not.toThrow();
  });
});

describe("searchLexical precision", () => {
  function shopNotes(): LexicalNoteInput[] {
    const base = { aliases: [], tags: [], headings: [] };
    return [
      { ...base, path: "Shop/Dust Collection.md", title: "Shop Air", body: "The dust collection system runs on a 2hp blower." },
      { ...base, path: "Shop/Sanding.md", title: "Sanding", body: "Sanding makes a lot of dust; wear a mask." },
      { ...base, path: "Shop/Library.md", title: "Library", body: "A collection of woodworking books." },
      { ...base, path: "Misc/Must.md", title: "Errands", body: "I must buy glue and just get it done." },
    ];
  }

  it("a two-term query returns only notes containing both terms when such notes exist", () => {
    const index = buildLexicalIndex(shopNotes());
    const results = searchLexical(index, "dust collection");
    expect(results.map((r) => r.path)).toEqual(["Shop/Dust Collection.md"]);
  });

  it("falls back to any-term matching when no note contains every term", () => {
    const index = buildLexicalIndex(shopNotes());
    const paths = searchLexical(index, "dust zeppelin").map((r) => r.path).sort();
    expect(paths).toEqual(["Shop/Dust Collection.md", "Shop/Sanding.md"]);
  });

  it("does not fuzzy-match a 4-letter term to a different 4-letter word", () => {
    const index = buildLexicalIndex(shopNotes());
    const paths = searchLexical(index, "dust").map((r) => r.path);
    expect(paths).not.toContain("Misc/Must.md");
    expect(paths.sort()).toEqual(["Shop/Dust Collection.md", "Shop/Sanding.md"]);
  });

  it("still fuzzy-matches longer terms", () => {
    const index = buildLexicalIndex(shopNotes());
    expect(searchLexical(index, "colection").map((r) => r.path)).toContain("Shop/Library.md");
  });
});

describe("upsertNoteInLexical", () => {
  it("adds a brand-new note", () => {
    const index = buildLexicalIndex(fixtureNotes());
    upsertNoteInLexical(index, {
      path: "games/newgame.md",
      title: "Brand New Game",
      aliases: [],
      tags: ["game"],
      headings: [],
      body: "A freshly indexed note.",
    });
    const results = searchLexical(index, "freshly");
    expect(results[0]?.path).toBe("games/newgame.md");
  });

  it("replaces an existing note without throwing, reflecting the new content", () => {
    const index = buildLexicalIndex(fixtureNotes());
    upsertNoteInLexical(index, {
      path: "games/thornrail.md",
      title: "Thornrail Renamed",
      aliases: [],
      tags: ["game"],
      headings: [],
      body: "Completely rewritten body about a spaceship instead.",
    });
    const spaceshipResults = searchLexical(index, "spaceship");
    expect(spaceshipResults[0]?.path).toBe("games/thornrail.md");
    // Old alias-only term no longer matches since aliases were replaced.
    const oldAliasResults = searchLexical(index, "Train Defense");
    expect(oldAliasResults.some((r) => r.path === "games/thornrail.md")).toBe(false);
  });
});
