// Pure-function unit tests for the Tasks view's note/heading grouping.
// Playwright coverage (checkbox toggling through complete_task, status/
// folder filters, the TASK_MISMATCH per-row error) lives in web.e2e.test.ts.
import { describe, expect, it } from "vitest";
import { groupTasksByNote } from "../../app/web/views/tasks.js";

describe("groupTasksByNote", () => {
  it("groups by note path then heading, preserving order", () => {
    const t = (path: string, line: number, heading: string | null) => ({
      path,
      line,
      text: `t${line}`,
      done: false,
      heading,
      url: "",
    });
    expect(groupTasksByNote([t("A.md", 1, "H1"), t("A.md", 2, "H1"), t("A.md", 5, "H2"), t("B.md", 1, null)])).toEqual([
      {
        path: "A.md",
        groups: [
          { heading: "H1", tasks: [t("A.md", 1, "H1"), t("A.md", 2, "H1")] },
          { heading: "H2", tasks: [t("A.md", 5, "H2")] },
        ],
      },
      { path: "B.md", groups: [{ heading: null, tasks: [t("B.md", 1, null)] }] },
    ]);
  });

  it("keeps a null heading between two same-named headings as its own group, never merging the two named groups", () => {
    const t = (path: string, line: number, heading: string | null) => ({
      path,
      line,
      text: `t${line}`,
      done: false,
      heading,
      url: "",
    });
    expect(groupTasksByNote([t("A.md", 1, "H1"), t("A.md", 2, null), t("A.md", 3, "H1")])).toEqual([
      {
        path: "A.md",
        groups: [
          { heading: "H1", tasks: [t("A.md", 1, "H1")] },
          { heading: null, tasks: [t("A.md", 2, null)] },
          { heading: "H1", tasks: [t("A.md", 3, "H1")] },
        ],
      },
    ]);
  });
});
