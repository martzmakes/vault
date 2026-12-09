// Heading-based chunking for RAG indexing. Pure TypeScript, no AWS calls.
import { createHash } from "node:crypto";
import type { Chunk, ParsedNote } from "./types.js";

const DEFAULT_MAX_CHARS = 6000;
const MIN_CHARS = 40;

interface RawSection {
  heading: string | null;
  headingPath: string;
  text: string;
}

function buildRawSections(note: ParsedNote): RawSection[] {
  const lines = note.body.split("\n");
  const sections: RawSection[] = [];

  const firstHeadingLine = note.headings.length > 0 ? note.headings[0].line : lines.length + 1;
  const preambleText = lines.slice(0, firstHeadingLine - 1).join("\n");
  sections.push({ heading: null, headingPath: note.title, text: preambleText });

  const stack: Array<{ level: number; text: string }> = [];
  for (let i = 0; i < note.headings.length; i++) {
    const heading = note.headings[i];
    while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) {
      stack.pop();
    }
    stack.push({ level: heading.level, text: heading.text });
    const headingPath = [note.title, ...stack.map((s) => s.text)].join(" > ");

    const startLine = heading.line;
    const endLine = i + 1 < note.headings.length ? note.headings[i + 1].line - 1 : lines.length;
    const text = lines.slice(startLine - 1, endLine).join("\n");
    sections.push({ heading: heading.text, headingPath, text });
  }

  return sections;
}

const SENTENCE_END_RE = /[.!?][)"'\]]*\s/g;

/**
 * Split one oversized piece (a paragraph with no blank lines, e.g. a pasted
 * log, CSV or minified JSON) into pieces of at most `maxChars`. Each cut
 * prefers the last line break in the window, then the last sentence end,
 * and falls back to a fixed-length cut; a boundary is only used when it
 * falls in the second half of the window, so pieces never get tiny.
 */
function hardSplit(text: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  const minCut = Math.floor(maxChars / 2);

  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    let cut = window.lastIndexOf("\n") + 1;
    if (cut < minCut) {
      cut = 0;
      SENTENCE_END_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SENTENCE_END_RE.exec(window)) !== null) {
        cut = match.index + match[0].length;
      }
    }
    if (cut < minCut) {
      cut = maxChars;
      // Never cut between the halves of a UTF-16 surrogate pair.
      const code = rest.charCodeAt(cut - 1);
      if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
    }
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest.length > 0) pieces.push(rest);
  return pieces;
}

/**
 * Split long section text into pieces of at most `maxChars`: first at blank
 * lines (packing paragraphs together), then, for any single paragraph that
 * is itself longer than `maxChars`, with `hardSplit`.
 */
function splitBySize(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];

  const paragraphs = text.split(/\n\s*\n/);
  const pieces: string[] = [];
  let current = "";

  for (const paragraph of paragraphs) {
    if (paragraph.length > maxChars) {
      if (current.length > 0) pieces.push(current);
      const parts = hardSplit(paragraph, maxChars);
      pieces.push(...parts.slice(0, -1));
      current = parts[parts.length - 1] ?? "";
      continue;
    }
    const candidate = current.length === 0 ? paragraph : `${current}\n\n${paragraph}`;
    if (candidate.length > maxChars && current.length > 0) {
      pieces.push(current);
      current = paragraph;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) pieces.push(current);

  return pieces.length > 0 ? pieces : [text];
}

export function chunkId(path: string, headingPath: string, ordinal: number): string {
  const hash = createHash("sha256").update(`${path}\u0000${headingPath}\u0000${ordinal}`, "utf8").digest("hex");
  return `c_${hash}`;
}

export function hashChunk(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function chunkNote(note: ParsedNote, opts?: { maxChars?: number }): Chunk[] {
  const maxChars = opts?.maxChars ?? DEFAULT_MAX_CHARS;
  const rawSections = buildRawSections(note);

  const ordinals = new Map<string, number>();
  const chunks: Chunk[] = [];

  for (const section of rawSections) {
    const trimmedLength = section.text.trim().length;

    // An empty section (typically a note with no text before its first
    // heading) has nothing to embed; Bedrock rejects empty input.
    if (trimmedLength === 0) continue;

    const prevChunk = chunks[chunks.length - 1];
    if (trimmedLength < MIN_CHARS && prevChunk && prevChunk.text.length + section.text.length + 2 <= maxChars) {
      const prev = prevChunk;
      prev.text = section.text.length > 0 ? `${prev.text}\n\n${section.text}`.trim() : prev.text;
      prev.hash = hashChunk(prev.text);
      continue;
    }

    const pieces = splitBySize(section.text, maxChars);
    for (const piece of pieces) {
      const ordinal = ordinals.get(section.headingPath) ?? 0;
      ordinals.set(section.headingPath, ordinal + 1);
      chunks.push({
        id: chunkId(note.path, section.headingPath, ordinal),
        path: note.path,
        headingPath: section.headingPath,
        heading: section.heading,
        ordinal,
        text: piece,
        hash: hashChunk(piece),
      });
    }
  }

  return chunks;
}
