import { describe, expect, it } from "vitest";
import { parseNote } from "../../src/core/obsidian.js";

const FIXTURE = `---
title: Thornrail
aliases: [Train Defense]
tags: [gamedev]
---
Some intro text about the project. #godot

See [[Godot]] and [[Roadmap#Milestones|the plan]].

![[map.png]]

\`\`\`
[[NotALink]] #nottag
\`\`\`

Inline code that should not count: \`[[AlsoNot]]\`.

## Swarm performance

Body text here.

### Profiling

More text.
`;

describe("parseNote", () => {
  const note = parseNote("Projects/Thornrail.md", FIXTURE);

  it("uses frontmatter title", () => {
    expect(note.title).toBe("Thornrail");
  });

  it("reads aliases from frontmatter", () => {
    expect(note.aliases).toEqual(["Train Defense"]);
  });

  it("merges frontmatter tags and inline tags, deduped and first-seen order", () => {
    expect(note.tags).toEqual(["gamedev", "godot"]);
  });

  it("extracts three links with correct fields", () => {
    expect(note.links).toHaveLength(3);

    const godot = note.links.find((l) => l.target === "Godot");
    expect(godot).toEqual({
      target: "Godot",
      heading: null,
      alias: null,
      embed: false,
      resolved: null,
    });

    const roadmap = note.links.find((l) => l.target === "Roadmap");
    expect(roadmap).toEqual({
      target: "Roadmap",
      heading: "Milestones",
      alias: "the plan",
      embed: false,
      resolved: null,
    });

    const embed = note.links.find((l) => l.target === "map.png");
    expect(embed).toEqual({
      target: "map.png",
      heading: null,
      alias: null,
      embed: true,
      resolved: null,
    });
  });

  it("does not produce links or tags from fenced or inline code", () => {
    const targets = note.links.map((l) => l.target);
    expect(targets).not.toContain("NotALink");
    expect(targets).not.toContain("AlsoNot");
    expect(note.tags).not.toContain("nottag");
  });

  it("collects attachments as non-.md embed targets", () => {
    expect(note.attachments).toEqual(["map.png"]);
  });

  it("extracts headings with GitHub-style slugs and line numbers", () => {
    const swarm = note.headings.find((h) => h.text === "Swarm performance");
    expect(swarm).toBeDefined();
    expect(swarm?.slug).toBe("swarm-performance");
    expect(swarm?.level).toBe(2);

    const profiling = note.headings.find((h) => h.text === "Profiling");
    expect(profiling).toBeDefined();
    expect(profiling?.slug).toBe("profiling");
    expect(profiling?.level).toBe(3);
    expect(profiling!.line).toBeGreaterThan(swarm!.line);
  });

  it("sets path from the argument", () => {
    expect(note.path).toBe("Projects/Thornrail.md");
  });

  it("keeps frontmatter raw text and parsed object", () => {
    expect(note.frontmatter.title).toBe("Thornrail");
    expect(note.frontmatterRaw).toContain("title: Thornrail");
  });
});

describe("parseNote title fallback", () => {
  it("falls back to the file stem when there is no frontmatter title", () => {
    const note = parseNote("Projects/No Title Here.md", "Just a body, no frontmatter.");
    expect(note.title).toBe("No Title Here");
    expect(note.frontmatterRaw).toBeNull();
    expect(note.aliases).toEqual([]);
    expect(note.tags).toEqual([]);
  });
});

describe("parseNote frontmatter tags variants", () => {
  it("accepts a single tag string", () => {
    const note = parseNote("a.md", "---\ntags: solo\n---\nbody");
    expect(note.tags).toEqual(["solo"]);
  });

  it("accepts a comma-separated tag string", () => {
    const note = parseNote("a.md", "---\ntags: one, two\n---\nbody");
    expect(note.tags).toEqual(["one", "two"]);
  });

  it("strips a leading # from frontmatter tags", () => {
    const note = parseNote("a.md", '---\ntags: ["#one", "two"]\n---\nbody');
    expect(note.tags).toEqual(["one", "two"]);
  });
});

describe("parseNote nested inline tags", () => {
  it("keeps nested tag paths like #a/b", () => {
    const note = parseNote("a.md", "Body with #a/b nested tag.");
    expect(note.tags).toContain("a/b");
  });
});

describe("parseNote does not read tags out of URLs or link destinations", () => {
  it("ignores the fragment of a Markdown link URL", () => {
    const note = parseNote("a.md", "See [the thread](https://mail.example.com/mail/u/0/#all/1a1d0d921ab0285e) for details.");
    expect(note.tags).toEqual([]);
  });

  it("ignores the fragment of a bare URL and of an autolink", () => {
    const note = parseNote("a.md", "Docs: https://example.com/guide#install and <https://example.com/faq#billing>.");
    expect(note.tags).toEqual([]);
  });

  it("ignores the heading fragment of a relative Markdown link and of an image", () => {
    const note = parseNote("a.md", "[plan](Roadmap.md#milestones) ![shot](img/a.png#crop)");
    expect(note.tags).toEqual([]);
  });

  it("ignores a destination that contains balanced parentheses or a title", () => {
    const note = parseNote("a.md", '[wiki](https://example.com/Tag_(metadata)#history "Tag #title")');
    expect(note.tags).toEqual([]);
  });

  it("ignores the URL of a reference-style link definition", () => {
    const note = parseNote("a.md", "[ref]: https://example.com/page#section\n");
    expect(note.tags).toEqual([]);
  });

  it("still reads real tags next to links, in link text and after a URL", () => {
    const note = parseNote(
      "a.md",
      "#first [about #second](https://example.com/x#frag) then https://example.com/y#frag #third\n#fourth/nested",
    );
    expect(note.tags).toEqual(["first", "second", "third", "fourth/nested"]);
  });

  it("keeps line positions stable: headings after a link are unaffected", () => {
    const note = parseNote("a.md", "[x](https://example.com/#all/abc)\n\n## Heading\n");
    expect(note.headings).toEqual([{ level: 2, text: "Heading", slug: "heading", line: 3 }]);
  });
});

describe("parseNote hostile and malformed frontmatter (C2, I1)", () => {
  it("never evaluates ---js frontmatter and does not throw", () => {
    const g = globalThis as { __pwned?: unknown };
    delete g.__pwned;
    const text = "---js\nmodule.exports = { x: (() => { globalThis.__pwned = true; return 1 })() }\n---\nbody text";
    const note = parseNote("evil.md", text);
    expect(g.__pwned).toBeUndefined();
    expect(note.frontmatter).toEqual({});
    expect(note.frontmatterError).toMatch(/js frontmatter is not supported/);
    expect(note.title).toBe("evil");
  });

  it("never evaluates ---javascript or ---JS frontmatter either", () => {
    const g = globalThis as { __pwned2?: unknown };
    delete g.__pwned2;
    for (const lang of ["javascript", "JS", "Javascript"]) {
      const note = parseNote("evil.md", `---${lang}\n{ title: (globalThis.__pwned2 = "pwned-" + (typeof process)) }\n---\nbody`);
      expect(g.__pwned2).toBeUndefined();
      expect(note.title).toBe("evil");
      expect(note.frontmatterError).toBeDefined();
    }
  });

  it("tolerates malformed YAML: empty frontmatter, raw block kept, whole text as body", () => {
    const text = "---\ntitle: Foo: Bar\ntags: [a, b\n---\n# Heading\n\nSee [[Other]].";
    const note = parseNote("Notes/Broken.md", text);
    expect(note.frontmatter).toEqual({});
    expect(note.frontmatterRaw).toBe("title: Foo: Bar\ntags: [a, b\n");
    expect(typeof note.frontmatterError).toBe("string");
    expect(note.body).toBe(text);
    expect(note.title).toBe("Broken");
    expect(note.links.map((l) => l.target)).toEqual(["Other"]);
    expect(note.headings.map((h) => h.text)).toEqual(["Heading"]);
  });

  it("tolerates an unsupported ---toml fence", () => {
    const text = '---toml\ntitle = "Toml"\n---\nBody.';
    const note = parseNote("t.md", text);
    expect(note.frontmatter).toEqual({});
    expect(note.frontmatterRaw).toBe('title = "Toml"\n');
    expect(note.frontmatterError).toMatch(/toml/);
    expect(note.body).toBe(text);
  });

  it("leaves frontmatterError unset for valid frontmatter", () => {
    const note = parseNote("a.md", "---\ntitle: Fine\n---\nbody");
    expect(note.frontmatterError).toBeUndefined();
    expect(note.frontmatter).toEqual({ title: "Fine" });
  });

  it("treats non-object YAML frontmatter as empty", () => {
    const note = parseNote("a.md", "---\njust a string\n---\nbody");
    expect(note.frontmatter).toEqual({});
    expect(note.body).toBe("body");
  });
});

describe("parseNote frontmatter scalar types (CORE_SCHEMA, no YAML timestamps)", () => {
  it("keeps an unquoted date scalar as a string, not a Date", () => {
    const note = parseNote("a.md", "---\ndate: 2026-09-20\n---\nbody");
    expect(note.frontmatter.date).toBe("2026-09-20");
    expect(typeof note.frontmatter.date).toBe("string");
  });

  it("keeps a date-shaped title as a string so it renders as written, not an ISO timestamp", () => {
    const note = parseNote("a.md", "---\ntitle: 2026-09-20\n---\nbody");
    expect(note.frontmatter.title).toBe("2026-09-20");
    expect(note.title).toBe("2026-09-20");
  });

  it("still parses integers as numbers", () => {
    const note = parseNote("a.md", "---\ncount: 3\n---\nbody");
    expect(note.frontmatter.count).toBe(3);
    expect(typeof note.frontmatter.count).toBe("number");
  });

  it("still parses booleans as booleans", () => {
    const note = parseNote("a.md", "---\ndone: true\n---\nbody");
    expect(note.frontmatter.done).toBe(true);
    expect(typeof note.frontmatter.done).toBe("boolean");
  });

  it("still parses a flow-sequence of bare words as an array", () => {
    const note = parseNote("a.md", "---\naliases: [A, B]\n---\nbody");
    expect(note.frontmatter.aliases).toEqual(["A", "B"]);
    expect(note.aliases).toEqual(["A", "B"]);
  });
});
