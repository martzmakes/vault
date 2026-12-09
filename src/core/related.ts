// "Related notes" scoring over the link graph, tag overlap, and precomputed
// vector-similarity neighbors. Pure TypeScript, no AWS calls: the caller
// supplies the graph, a backlink map, and vector neighbors as plain data.

import type { Graph } from "./types.js";

export interface VectorNeighbor {
  path: string;
  score: number;
}

export interface RelatedNoteResult {
  path: string;
  score: number;
  reasons: string[];
}

const LINK_WEIGHT = 3;
const TAG_WEIGHT = 1;
const VECTOR_WEIGHT = 5;

/**
 * Ranks candidate notes related to `path` by combining three signals:
 *   - a direct link between the source note and the candidate, in either
 *     direction (source -> candidate via its outlinks, or candidate ->
 *     source via the `backlinks` map), worth `LINK_WEIGHT` points;
 *   - each tag shared between the source and candidate, worth `TAG_WEIGHT`
 *     points per shared tag;
 *   - a precomputed vector-similarity neighbor score, worth
 *     `VECTOR_WEIGHT` times the neighbor's score.
 *
 * The source note itself is never returned. Ties are broken by path.
 */
export function relatedNotes(
  path: string,
  graph: Graph,
  backlinks: Record<string, string[]>,
  vectorNeighbors: VectorNeighbor[],
  limit = 10,
): RelatedNoteResult[] {
  const source = graph.notes[path];
  const sourceTags = new Set(source?.tags ?? []);

  const outgoingTargets = new Set(
    (source?.outlinks ?? [])
      .map((link) => link.resolved)
      .filter((target): target is string => Boolean(target) && target !== path),
  );
  const incomingSources = new Set((backlinks[path] ?? []).filter((p) => p !== path));

  const entries = new Map<string, { score: number; reasons: string[] }>();
  const entryFor = (candidatePath: string) => {
    let entry = entries.get(candidatePath);
    if (!entry) {
      entry = { score: 0, reasons: [] };
      entries.set(candidatePath, entry);
    }
    return entry;
  };

  // Direct link, either direction.
  const linkedPaths = new Set<string>([...outgoingTargets, ...incomingSources]);
  for (const candidatePath of linkedPaths) {
    if (candidatePath === path) continue;
    const entry = entryFor(candidatePath);
    entry.score += LINK_WEIGHT;
    entry.reasons.push("link");
  }

  // Shared tags.
  for (const [candidatePath, candidate] of Object.entries(graph.notes)) {
    if (candidatePath === path) continue;
    for (const tag of candidate.tags ?? []) {
      if (!sourceTags.has(tag)) continue;
      const entry = entryFor(candidatePath);
      entry.score += TAG_WEIGHT;
      entry.reasons.push(`tag:${tag}`);
    }
  }

  // Vector similarity.
  for (const neighbor of vectorNeighbors) {
    if (neighbor.path === path) continue;
    const entry = entryFor(neighbor.path);
    entry.score += VECTOR_WEIGHT * neighbor.score;
    entry.reasons.push("semantic");
  }

  return Array.from(entries.entries())
    .map(([candidatePath, { score, reasons }]) => ({ path: candidatePath, score, reasons }))
    .sort((a, b) => (b.score !== a.score ? b.score - a.score : a.path.localeCompare(b.path)))
    .slice(0, limit);
}
