#!/usr/bin/env node
// Standalone scale estimate for the lexical index and link graph at 10,000
// notes. Deliberately does not import anything from src/core (that package
// is being written concurrently by another task) — it generates synthetic
// notes in memory, builds a MiniSearch index and a link graph with the same
// shape the real indexer produces, gzips both, and reports sizes and load
// time. See docs/architecture.md §13 for the risk this measures.
//
// Usage: npm run bench

import { gzipSync } from "node:zlib";
import MiniSearch from "minisearch";

const NOTE_COUNT = 10_000;
const FOLDERS = ["Projects", "Areas", "People", "Daily", "Resources"];
const TAG_POOL = [
  "woodworking", "boardgames", "club", "shop", "reference", "project",
  "people", "finance", "maintenance", "tools", "daily", "furniture",
  "gamedev", "recipe", "travel", "garden", "music", "reading",
];
const WORD_POOL = [
  "walnut", "maple", "cedar", "router", "finish", "dust", "collector",
  "dice", "tower", "wingspan", "catan", "ledger", "shop", "club", "night",
  "table", "chisel", "sander", "poly", "oil", "slab", "offcut", "budget",
  "meeting", "schedule", "recipe", "garden", "compost", "trail", "map",
];

interface BenchNote {
  path: string;
  title: string;
  aliases: string[];
  tags: string[];
  headings: string[];
  body: string;
  outlinks: string[];
}

function pick<T>(arr: T[], n: number, seed: number): T[] {
  const out: T[] = [];
  for (let i = 0; i < n; i++) {
    out.push(arr[(seed + i * 7 + i * i) % arr.length]);
  }
  return out;
}

function words(n: number, seed: number): string {
  return pick(WORD_POOL, n, seed).join(" ");
}

function generateNotes(count: number): BenchNote[] {
  const notes: BenchNote[] = [];
  for (let i = 0; i < count; i++) {
    const folder = FOLDERS[i % FOLDERS.length];
    const title = `${words(2, i).replace(/\b\w/g, (c) => c.toUpperCase())} ${i}`;
    const path = `${folder}/${title.replace(/\s+/g, "-")}.md`;
    const aliasCount = i % 5 === 0 ? 1 : 0;
    const aliases = aliasCount ? [words(2, i + 1)] : [];
    const tagCount = 1 + (i % 3);
    const tags = Array.from(new Set(pick(TAG_POOL, tagCount, i)));
    const headingCount = 2 + (i % 4);
    const headings = Array.from({ length: headingCount }, (_, h) =>
      words(2, i + h * 13).replace(/\b\w/g, (c) => c.toUpperCase()),
    );
    const paragraphs = Array.from({ length: 3 + (i % 3) }, (_, p) => words(24, i + p * 31));
    const body = paragraphs.join("\n\n");

    // Build a handful of outgoing links to nearby notes so the graph has real
    // fan-out and fan-in, not just isolated nodes.
    const linkTargets = new Set<number>();
    linkTargets.add((i + 1) % count);
    linkTargets.add((i + count - 1) % count);
    linkTargets.add((i * 37 + 11) % count);
    const outlinks = Array.from(linkTargets)
      .filter((t) => t !== i)
      .map((t) => `${FOLDERS[t % FOLDERS.length]}/note-target-${t}.md`);

    notes.push({ path, title, aliases, tags, headings, body, outlinks });
  }
  return notes;
}

function sizeOf(value: unknown): { raw: number; gzipped: number } {
  const json = JSON.stringify(value);
  const raw = Buffer.byteLength(json, "utf8");
  const gzipped = gzipSync(Buffer.from(json, "utf8")).length;
  return { raw, gzipped };
}

function fmtMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

async function main() {
  console.log(`Generating ${NOTE_COUNT} synthetic notes in memory...`);
  const genStart = performance.now();
  const notes = generateNotes(NOTE_COUNT);
  const genMs = performance.now() - genStart;
  console.log(`  done in ${genMs.toFixed(0)} ms`);

  // --- Lexical index (mirrors src/core/lexical.ts's buildLexicalIndex config) ---
  console.log("\nBuilding MiniSearch lexical index...");
  const buildStart = performance.now();
  const index = new MiniSearch({
    idField: "path",
    fields: ["title", "aliases", "tags", "headings", "body"],
    storeFields: ["title", "path"],
    searchOptions: {
      boost: { title: 4, aliases: 3, headings: 2, tags: 2 },
      prefix: true,
      fuzzy: 0.2,
    },
  });
  index.addAll(
    notes.map((n) => ({
      path: n.path,
      title: n.title,
      aliases: n.aliases.join(" "),
      tags: n.tags.join(" "),
      headings: n.headings.join(" "),
      body: n.body,
    })),
  );
  const buildMs = performance.now() - buildStart;
  console.log(`  built in ${buildMs.toFixed(0)} ms`);

  const indexJson = index.toJSON();
  const indexSize = sizeOf(indexJson);

  // --- Link graph (mirrors the shape of src/core/types.ts's Graph) ---
  console.log("\nBuilding link graph...");
  const graphStart = performance.now();
  const graph = {
    version: 1 as const,
    notes: Object.fromEntries(
      notes.map((n) => [
        n.path,
        {
          path: n.path,
          title: n.title,
          aliases: n.aliases,
          tags: n.tags,
          headings: n.headings,
          outlinks: n.outlinks.map((target) => ({
            target,
            heading: null,
            alias: null,
            embed: false,
            resolved: target,
          })),
        },
      ]),
    ),
  };
  const graphMs = performance.now() - graphStart;
  console.log(`  built in ${graphMs.toFixed(0)} ms`);
  const graphSize = sizeOf(graph);

  // --- Cold load: serialize, gzip, then simulate a container cold start by
  // gunzipping and parsing back into a fresh MiniSearch instance. ---
  console.log("\nMeasuring cold load time (gzip -> parse -> MiniSearch.loadJSON)...");
  const indexJsonString = JSON.stringify(indexJson);
  const gz = gzipSync(Buffer.from(indexJsonString, "utf8"));
  const loadStart = performance.now();
  const { gunzipSync } = await import("node:zlib");
  const restoredString = gunzipSync(gz).toString("utf8");
  const restoredJson = JSON.parse(restoredString);
  const reloaded = MiniSearch.loadJSON(JSON.stringify(restoredJson), {
    idField: "path",
    fields: ["title", "aliases", "tags", "headings", "body"],
    storeFields: ["title", "path"],
  });
  const loadMs = performance.now() - loadStart;
  console.log(`  reloaded ${reloaded.documentCount} documents in ${loadMs.toFixed(0)} ms`);

  const mem = process.memoryUsage();

  console.log("\n=== bench-index results (10,000 synthetic notes) ===");
  console.log(`Notes generated:        ${notes.length}`);
  console.log(`Index build time:       ${buildMs.toFixed(0)} ms`);
  console.log(`Graph build time:       ${graphMs.toFixed(0)} ms`);
  console.log(`Lexical index size:     raw ${fmtMB(indexSize.raw)}, gzipped ${fmtMB(indexSize.gzipped)}`);
  console.log(`Link graph size:        raw ${fmtMB(graphSize.raw)}, gzipped ${fmtMB(graphSize.gzipped)}`);
  console.log(`Combined gzipped size:  ${fmtMB(indexSize.gzipped + graphSize.gzipped)}`);
  console.log(`Cold load time:         ${loadMs.toFixed(0)} ms (gunzip + JSON.parse + MiniSearch.loadJSON)`);
  console.log(`Process RSS after run:  ${fmtMB(mem.rss)}`);
  console.log(`Heap used after run:    ${fmtMB(mem.heapUsed)}`);

  const budgetMB = 50;
  const budgetLoadMs = 3000;
  const overSize = indexSize.gzipped / (1024 * 1024) > budgetMB;
  const overLoad = loadMs > budgetLoadMs;
  console.log(
    `\nBudget check (docs/architecture.md §13: <${budgetMB} MB gzipped index, <${budgetLoadMs}ms cold load): ` +
      `${overSize || overLoad ? "OVER BUDGET — consider sharding by top-level folder" : "within budget"}`,
  );
}

main().catch((err) => {
  console.error(`bench-index failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
