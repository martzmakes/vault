import { describe, expect, it } from "vitest";
import { appendToNote, replaceInNote } from "../../src/core/edits.js";

const NOTE = ["---", "title: Log", "---", "# Log", "", "## Monday", "- first", "", "## Tuesday", "- second", ""].join("\n");

describe("appendToNote", () => {
  it("adds the text on its own line at the end and keeps one trailing newline", () => {
    expect(appendToNote("a\n", "b")).toEqual({ text: "a\nb\n" });
    expect(appendToNote("a", "b\n")).toEqual({ text: "a\nb\n" });
  });

  it("starts an empty note with the text", () => {
    expect(appendToNote("", "- entry")).toEqual({ text: "- entry\n" });
  });

  it("appends at the end of a heading's section, before the blank line that precedes the next heading", () => {
    const result = appendToNote(NOTE, "- added", "monday");
    expect(result).toEqual({
      text: ["---", "title: Log", "---", "# Log", "", "## Monday", "- first", "- added", "", "## Tuesday", "- second", ""].join("\n"),
    });
  });

  it("appends to the last section without losing the trailing newline", () => {
    const result = appendToNote(NOTE, "- added\n- more", "Tuesday");
    expect(result).toEqual({
      text: ["---", "title: Log", "---", "# Log", "", "## Monday", "- first", "", "## Tuesday", "- second", "- added", "- more", ""].join("\n"),
    });
  });

  it("treats deeper headings as part of the section", () => {
    const text = ["# A", "intro", "## A1", "inner", "# B", "other"].join("\n");
    expect(appendToNote(text, "tail", "A")).toEqual({ text: ["# A", "intro", "## A1", "inner", "tail", "# B", "other"].join("\n") });
  });

  it("appends directly under a heading that has no content yet", () => {
    const text = ["# A", "", "# B", "x", ""].join("\n");
    expect(appendToNote(text, "new", "A")).toEqual({ text: ["# A", "new", "", "# B", "x", ""].join("\n") });
  });

  it("leaves frontmatter byte for byte", () => {
    const result = appendToNote(NOTE, "- added", "Monday");
    expect("text" in result && result.text.startsWith("---\ntitle: Log\n---\n")).toBe(true);
  });

  it("reports the headings that exist when the heading is not found", () => {
    expect(appendToNote(NOTE, "x", "Friday")).toEqual({ error: "heading_not_found", availableHeadings: ["Log", "Monday", "Tuesday"] });
  });
});

describe("replaceInNote", () => {
  it("replaces a passage that occurs once", () => {
    expect(replaceInNote("status: open\nbody", "status: open", "status: done")).toEqual({ text: "status: done\nbody", replacements: 1 });
  });

  it("refuses a passage that does not occur", () => {
    expect(replaceInNote("abc", "x", "y")).toEqual({ error: "not_found" });
  });

  it("refuses an ambiguous passage unless replace_all is set", () => {
    expect(replaceInNote("a a a", "a", "b")).toEqual({ error: "ambiguous", matches: 3 });
    expect(replaceInNote("a a a", "a", "b", true)).toEqual({ text: "b b b", replacements: 3 });
  });

  it("refuses an empty passage", () => {
    expect(replaceInNote("abc", "", "y")).toEqual({ error: "empty" });
  });

  it("inserts the new text literally, including dollar signs", () => {
    expect(replaceInNote("price: X", "X", "$& $1 $$")).toEqual({ text: "price: $& $1 $$", replacements: 1 });
  });
});
