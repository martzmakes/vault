import { describe, expect, it } from "vitest";
import { parseNote } from "../../src/core/obsidian.js";
import { extractTasks, toggleTaskLine } from "../../src/core/tasks.js";

function tasksOf(text: string) {
  const note = parseNote("T.md", text);
  return extractTasks(note.body, note.headings);
}

describe("extractTasks", () => {
  it("finds open and done checkboxes with -, * and + markers, in body order", () => {
    const tasks = tasksOf(["- [ ] one", "* [x] two", "+ [X] three", "- [ ]   four  ", "- not a task", "-[ ] no space"].join("\n"));
    expect(tasks).toEqual([
      { line: 1, text: "one", done: false, heading: null, indent: 0 },
      { line: 2, text: "two", done: true, heading: null, indent: 0 },
      { line: 3, text: "three", done: true, heading: null, indent: 0 },
      { line: 4, text: "four", done: false, heading: null, indent: 0 },
    ]);
  });

  it("records the nearest preceding heading and the indent of nested items", () => {
    const tasks = tasksOf(["# Plan", "", "## Morning", "- [ ] wake", "  - [ ] coffee", "## Evening", "- [x] sleep"].join("\n"));
    expect(tasks).toEqual([
      { line: 4, text: "wake", done: false, heading: "Morning", indent: 0 },
      { line: 5, text: "coffee", done: false, heading: "Morning", indent: 2 },
      { line: 7, text: "sleep", done: true, heading: "Evening", indent: 0 },
    ]);
  });

  it("ignores checkboxes inside fenced code blocks but keeps line numbers", () => {
    const tasks = tasksOf(["- [ ] real", "```", "- [ ] fake", "```", "~~~md", "- [x] also fake", "~~~", "- [ ] real too"].join("\n"));
    expect(tasks.map((t) => [t.line, t.text])).toEqual([
      [1, "real"],
      [8, "real too"],
    ]);
  });

  it("numbers lines relative to the body, after frontmatter, like headings do", () => {
    const text = ["---", "title: T", "tags: [x]", "---", "# H", "- [ ] first"].join("\n");
    const note = parseNote("T.md", text);
    expect(note.headings[0]?.line).toBe(1);
    expect(extractTasks(note.body, note.headings)).toEqual([{ line: 2, text: "first", done: false, heading: "H", indent: 0 }]);
  });

  it("returns an empty list for a note without checkboxes", () => {
    expect(tasksOf("# Nothing here\n\nJust prose.")).toEqual([]);
  });
});

describe("toggleTaskLine", () => {
  const text = ["---", "title: T", "---", "# H", "- [ ] first", "- [x] second", "```", "- [ ] fenced", "```"].join("\n");
  it("flips exactly the marker on the body-relative line and reports the task text", () => {
    const r = toggleTaskLine(text, 2, true);
    expect(r).toEqual({ text: text.replace("- [ ] first", "- [x] first"), taskText: "first" });
    const back = toggleTaskLine(text, 3, false);
    expect(back).toEqual({ text: text.replace("- [x] second", "- [ ] second"), taskText: "second" });
  });
  it("reports not_a_task with the current line text for prose, headings, fenced items and out-of-range lines", () => {
    expect(toggleTaskLine(text, 1, true)).toEqual({ error: "not_a_task", currentText: "# H" });
    expect(toggleTaskLine(text, 5, true)).toEqual({ error: "not_a_task", currentText: "- [ ] fenced" });
    expect(toggleTaskLine(text, 99, true)).toEqual({ error: "not_a_task", currentText: null });
  });
});
