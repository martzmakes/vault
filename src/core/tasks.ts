// Checkbox extraction. A task is a Markdown list item whose first token is a
// checkbox marker, outside fenced code. Line numbers are body-relative and
// 1-based, the same convention as Heading.line, so a client can take a line
// from list_tasks straight to complete_task.
import type { Heading, Task } from "./types.js";
import { parseNote } from "./obsidian.js";

export const TASK_LINE_RE = /^(\s*)[-*+] \[( |x|X)\] (.*)$/;
const FENCE_RE = /^\s*(```|~~~)/;

export function extractTasks(body: string, headings: Heading[]): Task[] {
  const headingAt = new Map(headings.map((h) => [h.line, h.text]));
  const tasks: Task[] = [];
  let currentHeading: string | null = null;
  let fence: string | null = null;

  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      if (fence === null) fence = fenceMatch[1];
      else if (fenceMatch[1] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;

    const heading = headingAt.get(lineNo);
    if (heading !== undefined) currentHeading = heading;

    const match = TASK_LINE_RE.exec(line);
    if (!match) continue;
    tasks.push({
      line: lineNo,
      text: match[3].trim(),
      done: match[2] !== " ",
      heading: currentHeading,
      indent: match[1].length,
    });
  }
  return tasks;
}

/** Flip the checkbox marker on `bodyLine` (1-based, body-relative) of a full note text. */
export function toggleTaskLine(
  text: string,
  bodyLine: number,
  done: boolean,
): { text: string; taskText: string } | { error: "not_a_task"; currentText: string | null } {
  const { body } = parseNote("x.md", text);
  const fullLines = text.split("\n");
  const offset = fullLines.length - body.split("\n").length;
  const idx = offset + bodyLine - 1;
  if (bodyLine < 1 || idx >= fullLines.length) return { error: "not_a_task", currentText: null };
  // Fenced lines are not tasks: reuse extractTasks' judgement.
  const fenced = !extractTasks(body, []).some((t) => t.line === bodyLine);
  const match = TASK_LINE_RE.exec(fullLines[idx]);
  if (!match || fenced) return { error: "not_a_task", currentText: fullLines[idx] };
  const marker = done ? "x" : " ";
  fullLines[idx] = `${match[1]}${fullLines[idx].trimStart()[0]} [${marker}] ${match[3]}`;
  return { text: fullLines.join("\n"), taskText: match[3].trim() };
}
