// Obsidian note parsing: frontmatter, tags, wikilinks, embeds, headings.
// Pure TypeScript, no AWS calls. See docs/architecture.md
// (code-block exclusion).
import matter from "gray-matter";
import * as yaml from "js-yaml";
import { basename, extname } from "node:path";
import type { Heading, Link, ParsedNote } from "./types.js";

const FENCED_CODE_RE = /^[ \t]*```[^\n]*\n[\s\S]*?\n[ \t]*```[ \t]*$/gm;
const INLINE_CODE_RE = /`[^`\n]*`/g;
const INLINE_TAG_RE = /#([\p{L}][\p{L}\p{N}_/-]*)/gu;
const WIKILINK_RE = /(!)?\[\[([^\]]+)\]\]/g;
// The "(destination "title")" half of a Markdown link or image, with one level
// of balanced parentheses in the destination. The link text is left alone.
const MD_LINK_DEST_RE = /\]\((?:[^()\n]|\([^()\n]*\))*\)/g;
// A bare URL, an autolink's inside, or a reference definition's target.
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>]+/gi;
const HEADING_LINE_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;

/** Replace every non-newline character with a space, keeping line/col positions stable. */
function blank(chunk: string): string {
  return chunk.replace(/[^\n]/g, " ");
}

/**
 * Blank out fenced and inline code so downstream regex scans (links, tags,
 * headings) never see their contents, while preserving line numbers.
 */
function stripCode(text: string): string {
  let out = text.replace(FENCED_CODE_RE, (m) => blank(m));
  out = out.replace(INLINE_CODE_RE, (m) => blank(m));
  return out;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s+/g, "-");
}

function normalizeFrontmatterList(value: unknown, opts: { stripHash?: boolean } = {}): string[] {
  if (value === null || value === undefined) return [];
  let items: string[];
  if (Array.isArray(value)) {
    items = value.map((v) => String(v));
  } else if (typeof value === "string") {
    items = value.split(",");
  } else {
    items = [String(value)];
  }
  return items
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => (opts.stripHash && s.startsWith("#") ? s.slice(1) : s));
}

/** The tags a note declares in its frontmatter (`tags:` as a list or a comma-separated string), without '#'. */
export function frontmatterTags(frontmatter: Record<string, unknown>): string[] {
  return normalizeFrontmatterList(frontmatter.tags, { stripHash: true });
}

function dedupeInOrder(items: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function extractHeadings(strippedBody: string): Heading[] {
  const headings: Heading[] = [];
  const lines = strippedBody.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const match = HEADING_LINE_RE.exec(lines[i]);
    HEADING_LINE_RE.lastIndex = 0;
    if (!match) continue;
    const level = match[1].length;
    const text = match[2].trim();
    headings.push({ level, text, slug: slugify(text), line: i + 1 });
  }
  return headings;
}

function parseWikilinkInner(inner: string): { target: string; heading: string | null; alias: string | null } {
  let rest = inner;
  let alias: string | null = null;
  const pipeIdx = rest.indexOf("|");
  if (pipeIdx !== -1) {
    alias = rest.slice(pipeIdx + 1).trim();
    rest = rest.slice(0, pipeIdx);
  }
  let heading: string | null = null;
  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1) {
    heading = rest.slice(hashIdx + 1).trim();
    rest = rest.slice(0, hashIdx);
  }
  return { target: rest.trim(), heading, alias };
}

function extractLinks(strippedBody: string): Link[] {
  const links: Link[] = [];
  let match: RegExpExecArray | null;
  WIKILINK_RE.lastIndex = 0;
  while ((match = WIKILINK_RE.exec(strippedBody)) !== null) {
    const embed = match[1] === "!";
    const { target, heading, alias } = parseWikilinkInner(match[2]);
    if (target.length === 0) continue;
    links.push({ target, heading, alias, embed, resolved: null });
  }
  return links;
}

function extractInlineTags(strippedBody: string): string[] {
  const tags: string[] = [];
  let match: RegExpExecArray | null;
  INLINE_TAG_RE.lastIndex = 0;
  while ((match = INLINE_TAG_RE.exec(strippedBody)) !== null) {
    tags.push(match[1]);
  }
  return tags;
}

/**
 * gray-matter options used for every parse.
 *
 * gray-matter's built-in `javascript` engine `eval`s the frontmatter when the
 * opening fence names a language (`---js`, `---javascript`; the `js` alias
 * resolves to `javascript`). Notes are untrusted content, so that engine is
 * replaced with one that refuses to run. The refusal surfaces as an ordinary
 * frontmatter parse error (see `parseNote`).
 *
 * gray-matter's built-in `yaml` engine binds js-yaml's `DEFAULT_SAFE_SCHEMA`,
 * which includes YAML 1.1's implicit timestamp type: an unquoted
 * `2026-09-20` parses to a `Date`, and later serializes as
 * `2026-09-20T00:00:00.000Z` — so `title: 2026-09-20` shows as an ISO
 * timestamp in every client, even though Obsidian itself keeps the scalar as
 * written. That engine is replaced with one bound to js-yaml's
 * `CORE_SCHEMA`, which has no timestamp type (dates stay strings) but still
 * resolves ints, floats, booleans and null.
 *
 * Passing any options object also disables gray-matter's module-level cache,
 * which is keyed on the full note text and never evicted: an unbounded memory
 * leak in a warm Lambda.
 */
const MATTER_OPTIONS = {
  engines: {
    yaml: {
      parse: (input: string): object => (yaml.load(input, { schema: yaml.CORE_SCHEMA }) as object) ?? {},
      stringify: (data: object): string => yaml.dump(data, { schema: yaml.CORE_SCHEMA }),
    },
    javascript: {
      parse: (): object => {
        throw new Error("js frontmatter is not supported");
      },
      stringify: (): string => "",
    },
  },
};

/**
 * The raw frontmatter block (between the opening `---` line and the closing
 * `---` line) of a note whose frontmatter failed to parse, or null when the
 * text does not open with a frontmatter fence.
 */
function rawFrontmatterBlock(text: string): string | null {
  if (!text.startsWith("---")) return null;
  const firstNewline = text.indexOf("\n");
  if (firstNewline === -1) return null;
  const rest = text.slice(firstNewline + 1);
  const close = /^---[ \t]*\r?$/m.exec(rest);
  const block = close ? rest.slice(0, close.index) : rest;
  return block.trim().length > 0 ? block : null;
}

interface FrontmatterSplit {
  frontmatter: Record<string, unknown>;
  frontmatterRaw: string | null;
  body: string;
  frontmatterError?: string;
}

/**
 * Split a note into frontmatter and body. Never throws: malformed YAML, an
 * unknown fence language (`---toml`) and the disabled `---js` engine all
 * yield empty frontmatter, the raw block, the error text, and the WHOLE text
 * as the body (Obsidian itself tolerates such notes, and one bad note must
 * not break indexing or search).
 */
function splitFrontmatter(text: string): FrontmatterSplit {
  try {
    const parsed = matter(text, MATTER_OPTIONS);
    const data = parsed.data;
    const frontmatter =
      data !== null && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
    const frontmatterRaw = parsed.matter && parsed.matter.trim().length > 0 ? parsed.matter : null;
    return { frontmatter, frontmatterRaw, body: parsed.content };
  } catch (err) {
    return {
      frontmatter: {},
      frontmatterRaw: rawFrontmatterBlock(text),
      body: text,
      frontmatterError: err instanceof Error ? err.message : String(err),
    };
  }
}

export function parseNote(path: string, text: string): ParsedNote {
  const { frontmatter, frontmatterRaw, body, frontmatterError } = splitFrontmatter(text);

  const rawTitle = frontmatter.title;
  const stem = basename(path, extname(path));
  const title = typeof rawTitle === "string" && rawTitle.trim().length > 0 ? rawTitle : stem;

  const aliases = normalizeFrontmatterList(frontmatter.aliases);

  const strippedBody = stripCode(body);
  const links = extractLinks(strippedBody);

  // Wikilink headings use "#" too (e.g. [[Roadmap#Milestones]]); blank the
  // links out before scanning for inline #tags so those don't get counted.
  // A "#fragment" in a Markdown link destination or a URL is not a tag either
  // (https://host/#all/1a2b would otherwise index the tag "all/1a2b").
  const bodyForTags = strippedBody
    .replace(WIKILINK_RE, (m) => blank(m))
    .replace(MD_LINK_DEST_RE, (m) => blank(m))
    .replace(URL_RE, (m) => blank(m));
  const inlineTags = extractInlineTags(bodyForTags);
  const tags = dedupeInOrder([...frontmatterTags(frontmatter), ...inlineTags]);
  const attachments = dedupeInOrder(
    links.filter((l) => l.embed && !/\.md$/i.test(l.target)).map((l) => l.target),
  );

  const headings = extractHeadings(strippedBody);

  return {
    path,
    title,
    frontmatter,
    frontmatterRaw,
    body,
    aliases,
    tags,
    headings,
    links,
    attachments,
    ...(frontmatterError !== undefined ? { frontmatterError } : {}),
  };
}
