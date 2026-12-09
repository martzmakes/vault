// Wikilink resolution and backlink graph building. Pure TypeScript, no AWS calls.
import type { Graph, GraphNote } from "./types.js";
import { slugify } from "./obsidian.js";

function basename(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? path : path.slice(idx + 1);
}

function stem(path: string): string {
  const base = basename(path);
  return base.endsWith(".md") ? base.slice(0, -3) : base;
}

function dirname(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

/**
 * The heading a link points into, normalized for comparison, or null when
 * the link has no usable heading. `[[Note#A#B]]` points at the nested heading
 * "B"; `[[Note#^block]]` (or a trailing `#^block`) is a block reference, which
 * cannot be matched against heading texts and is dropped.
 */
function linkHeadingKeys(heading: string | null | undefined): { text: string; slug: string } | null {
  if (!heading) return null;
  const segments = heading
    .split("#")
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith("^"));
  const last = segments[segments.length - 1];
  if (!last) return null;
  return { text: last.toLowerCase(), slug: slugify(last) };
}

function hasHeading(note: GraphNote | undefined, keys: { text: string; slug: string }): boolean {
  if (!note) return false;
  return note.headings.some((h) => h.trim().toLowerCase() === keys.text || slugify(h) === keys.slug);
}

export interface ResolveLinkOptions {
  /** Path of the note containing the link; used to prefer a same-folder candidate. */
  fromPath?: string;
  /** The link's heading (`[[target#heading]]`); used to prefer a candidate that has it. */
  heading?: string | null;
}

/**
 * Break a tie between several candidate paths for one link:
 * 1. candidates that contain the link's heading (case-insensitive, or by slug);
 * 2. then candidates in the same folder as the linking note;
 * 3. then the shortest path, then alphabetical.
 */
function pickBest(candidates: string[], notes: Record<string, GraphNote>, opts: ResolveLinkOptions): string | null {
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  let pool = candidates;

  const keys = linkHeadingKeys(opts.heading);
  if (keys) {
    const withHeading = pool.filter((p) => hasHeading(notes[p], keys));
    if (withHeading.length > 0) pool = withHeading;
  }

  if (opts.fromPath !== undefined && pool.length > 1) {
    const fromDir = dirname(opts.fromPath);
    const sameFolder = pool.filter((p) => dirname(p) === fromDir);
    if (sameFolder.length > 0) pool = sameFolder;
  }

  return [...pool].sort((a, b) => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0))[0];
}

/**
 * Resolve a wikilink target to a note path.
 * Order: exact path (with or without .md), then basename match, then
 * case-insensitive alias match. When a tier has several candidates, see
 * {@link pickBest} for the tie-break (heading, same folder, shortest, alphabetical).
 */
export function resolveLink(
  target: string,
  notes: Record<string, GraphNote>,
  opts: ResolveLinkOptions = {},
): string | null {
  if (notes[target]) return target;

  const withMd = target.endsWith(".md") ? target : `${target}.md`;
  if (notes[withMd]) return withMd;

  const targetStem = target.endsWith(".md") ? target.slice(0, -3) : target;

  const basenameMatches: string[] = [];
  for (const path of Object.keys(notes)) {
    if (stem(path) === targetStem) basenameMatches.push(path);
  }
  const basenameMatch = pickBest(basenameMatches, notes, opts);
  if (basenameMatch) return basenameMatch;

  const targetLower = target.toLowerCase();
  const aliasMatches: string[] = [];
  for (const [path, note] of Object.entries(notes)) {
    if (note.aliases.some((alias) => alias.toLowerCase() === targetLower)) {
      aliasMatches.push(path);
    }
  }
  return pickBest(aliasMatches, notes, opts);
}

/** Invert every note's resolved outlinks into a sorted, deduped backlink map. */
export function buildBacklinks(graph: Graph): Record<string, string[]> {
  const backlinks: Record<string, Set<string>> = {};

  for (const [path, note] of Object.entries(graph.notes)) {
    for (const link of note.outlinks) {
      if (!link.resolved) continue;
      if (link.resolved === path) continue;
      if (!backlinks[link.resolved]) backlinks[link.resolved] = new Set();
      backlinks[link.resolved].add(path);
    }
  }

  const result: Record<string, string[]> = {};
  for (const [target, sources] of Object.entries(backlinks)) {
    result[target] = Array.from(sources).sort();
  }
  return result;
}
