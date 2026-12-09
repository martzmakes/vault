// Lexical (keyword) search index over vault notes, backed by MiniSearch.
// Pure TypeScript, no AWS calls: callers supply plain note data and get a
// MiniSearch instance back (or operate on one) so this module stays testable
// in isolation.

import MiniSearch, { type Options, type SearchResult } from "minisearch";

export interface LexicalNoteInput {
  path: string;
  title: string;
  aliases: string[];
  tags: string[];
  headings: string[];
  body: string;
}

export interface LexicalSearchResult {
  path: string;
  title: string;
  score: number;
  terms: string[];
}

/**
 * Result array returned by {@link searchLexical}. When the query was a
 * double-quoted phrase, `phrase` holds the unquoted text so the caller can
 * confirm the candidates actually contain that phrase verbatim.
 */
export type LexicalSearchResults = LexicalSearchResult[] & { phrase?: string };

const ARRAY_FIELDS = new Set(["aliases", "tags", "headings"]);

// Shared MiniSearch configuration used both when building a fresh index and
// when rehydrating one from JSON, so the two stay in sync.
const MINISEARCH_OPTIONS: Options<LexicalNoteInput> = {
  fields: ["title", "aliases", "tags", "headings", "body"],
  storeFields: ["title", "path"],
  idField: "path",
  extractField: (document, fieldName) => {
    const value = (document as unknown as Record<string, unknown>)[fieldName];
    if (ARRAY_FIELDS.has(fieldName) && Array.isArray(value)) {
      return value.join(" ");
    }
    return value;
  },
  searchOptions: {
    boost: { title: 4, aliases: 3, headings: 2, tags: 2 },
    prefix: true,
    fuzzy: 0.2,
  },
};

export function buildLexicalIndex(notes: LexicalNoteInput[]): MiniSearch<LexicalNoteInput> {
  const index = new MiniSearch<LexicalNoteInput>(MINISEARCH_OPTIONS);
  index.addAll(notes);
  return index;
}

export function serializeLexical(index: MiniSearch<LexicalNoteInput>): string {
  return JSON.stringify(index.toJSON());
}

export function loadLexical(json: string): MiniSearch<LexicalNoteInput> {
  return MiniSearch.loadJSON<LexicalNoteInput>(json, MINISEARCH_OPTIONS);
}

function toResult(raw: SearchResult): LexicalSearchResult {
  return {
    path: raw.path as string,
    title: raw.title as string,
    score: raw.score,
    terms: raw.terms,
  };
}

export function searchLexical(
  index: MiniSearch<LexicalNoteInput>,
  query: string,
  limit = 20,
): LexicalSearchResults {
  const trimmed = query.trim();
  const isPhrase = trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"');

  if (isPhrase) {
    const inner = trimmed.slice(1, -1);
    const raw = index.search(inner, { combineWith: "AND", fuzzy: false });
    const results = raw.slice(0, limit).map(toResult) as LexicalSearchResults;
    results.phrase = inner;
    return results;
  }

  // Precision first: every term must match (AND); only when no note matches
  // all of them fall back to any-term (OR). Fuzzy matching is limited to
  // terms of 5+ characters (a 0.2 edit budget on a 4-letter word turns
  // "dust" into "must"/"just"), and prefix matching to terms of 3+.
  const options = {
    fuzzy: (term: string) => (term.length >= 5 ? 0.2 : false),
    prefix: (term: string) => term.length >= 3,
  };
  let raw = index.search(trimmed, { ...options, combineWith: "AND" });
  if (raw.length === 0) raw = index.search(trimmed, { ...options, combineWith: "OR" });
  return raw.slice(0, limit).map(toResult) as LexicalSearchResults;
}

export function upsertNoteInLexical(
  index: MiniSearch<LexicalNoteInput>,
  note: LexicalNoteInput,
): void {
  if (index.has(note.path)) {
    index.discard(note.path);
  }
  index.add(note);
}

export function removeNoteFromLexical(index: MiniSearch<LexicalNoteInput>, path: string): void {
  if (index.has(path)) {
    index.discard(path);
  }
}
