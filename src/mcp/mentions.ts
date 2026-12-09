// Composer at-mentions (`capabilities.extensions["openai/mentions"]`) and the
// `vault://` note resources they link to. A mention is a ResourceLink whose
// URI names a vault and a note path; the `vault_note` resource template
// (tools.ts) serves those URIs to any host that reads them.
import { encodeNotePath } from "../core/urls.js";
import type { GraphNote } from "../core/types.js";

export const MENTIONS_SEARCH_TOOL = "search_mentions";
export const NOTE_URI_SCHEME = "vault:";
export const NOTE_URI_TEMPLATE = "vault://{vault}/{+path}";
export const MENTION_LIMIT = 20;

/** `vault://<vaultId>/<percent-encoded path segments>`. */
export function noteResourceUri(vaultId: string, path: string): string {
  return `vault://${encodeURIComponent(vaultId)}/${encodeNotePath(path)}`;
}

/** Inverse of noteResourceUri; null for anything that is not a well-formed vault:// note URI. */
export function parseNoteResourceUri(uri: string): { vaultId: string; path: string } | null {
  const match = /^vault:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!match) return null;
  try {
    const vaultId = decodeURIComponent(match[1]!);
    const path = match[2]!
      .split("/")
      .map((segment) => decodeURIComponent(segment))
      .join("/");
    if (!vaultId || !path) return null;
    return { vaultId, path };
  } catch {
    return null;
  }
}

function score(note: GraphNote, q: string): number {
  const title = note.title.toLowerCase();
  const path = note.path.toLowerCase();
  if (title === q) return 100;
  if (title.startsWith(q)) return 80;
  if (note.aliases.some((a) => a.toLowerCase().startsWith(q))) return 70;
  if (title.split(/\s+/).some((word) => word.startsWith(q))) return 60;
  if (title.includes(q)) return 50;
  if (note.aliases.some((a) => a.toLowerCase().includes(q))) return 40;
  if (path.includes(q)) return 30;
  return 0;
}

/**
 * Typeahead ranking over the graph's notes: exact title, then title prefix,
 * alias prefix, word prefix, substring, alias substring, path substring. An
 * empty query lists the most recently modified notes.
 */
export function rankMentions(notes: GraphNote[], query: string, limit = MENTION_LIMIT): GraphNote[] {
  const q = query.trim().toLowerCase();
  if (q === "") {
    return [...notes].sort((a, b) => (b.modified ?? "").localeCompare(a.modified ?? "") || a.path.localeCompare(b.path)).slice(0, limit);
  }
  return notes
    .map((note) => ({ note, s: score(note, q) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s || a.note.path.length - b.note.path.length || a.note.path.localeCompare(b.note.path))
    .slice(0, limit)
    .map((r) => r.note);
}
