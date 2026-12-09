// Partial edits to a note's full text, so an agent can add to or change a
// large note without resending it. Pure string work: the tools in
// src/mcp/tools.ts wrap these in an etag-guarded read, modify, write.
import { parseNote } from "./obsidian.js";

export type AppendResult = { text: string } | { error: "heading_not_found"; availableHeadings: string[] };

export type ReplaceResult =
  | { text: string; replacements: number }
  | { error: "empty" }
  | { error: "not_found" }
  | { error: "ambiguous"; matches: number };

/**
 * Add `addition` on its own line(s): at the end of the note, or, given
 * `heading`, at the end of that heading's section (after its last non-blank
 * line, so the blank line before the next heading stays where it was). A
 * section runs to the next heading of the same or a higher level, as in
 * read_note. The heading match is case-insensitive on the heading's text.
 */
export function appendToNote(text: string, addition: string, heading?: string): AppendResult {
  const added = addition.replace(/\n+$/, "");

  if (heading === undefined) {
    if (text.length === 0) return { text: `${added}\n` };
    return { text: `${text.endsWith("\n") ? text : `${text}\n`}${added}\n` };
  }

  const { body, headings } = parseNote("x.md", text);
  const target = headings.find((h) => h.text.trim().toLowerCase() === heading.trim().toLowerCase());
  if (!target) return { error: "heading_not_found", availableHeadings: headings.map((h) => h.text) };

  const bodyLines = body.split("\n");
  let endLine = bodyLines.length; // inclusive, 1-based, body-relative
  for (const h of headings) {
    if (h.line > target.line && h.level <= target.level) {
      endLine = h.line - 1;
      break;
    }
  }
  while (endLine > target.line && bodyLines[endLine - 1].trim() === "") endLine--;

  const fullLines = text.split("\n");
  const offset = fullLines.length - bodyLines.length;
  fullLines.splice(offset + endLine, 0, ...added.split("\n"));
  return { text: fullLines.join("\n") };
}

/**
 * Replace `oldText` with `newText`. The passage must occur exactly once
 * unless `replaceAll` is set, so an edit never lands somewhere the caller
 * did not look. `newText` is inserted literally.
 */
export function replaceInNote(text: string, oldText: string, newText: string, replaceAll = false): ReplaceResult {
  if (oldText.length === 0) return { error: "empty" };
  const parts = text.split(oldText);
  const matches = parts.length - 1;
  if (matches === 0) return { error: "not_found" };
  if (matches > 1 && !replaceAll) return { error: "ambiguous", matches };
  return { text: parts.join(newText), replacements: matches };
}
