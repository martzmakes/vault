import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import type MiniSearch from "minisearch";
import { createHandler, indexNote, removeNote, type IndexerDeps, type IndexerIndexStore, type IndexScope, excerptOf } from "../../src/indexer/handler.js";
import type { LexicalNoteInput } from "../../src/core/lexical.js";
import { CURRENT_SIDECAR_SCHEMA } from "../../src/core/types.js";
import type { Graph, NoteChangedPayload, Sidecar, TasksIndex } from "../../src/core/types.js";
import type { VectorItem } from "../../src/aws/vectors.js";
import { NUDGE_WINDOW_MS, createNudger, trailingMessageBody, type NudgeConfig } from "../../src/indexer/nudge.js";

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function etagFor(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

class FakeVaultStore {
  private notes = new Map<string, { content: string; etag: string; lastModified: string; metadata: Record<string, string> }>();

  set(path: string, content: string): string {
    const etag = etagFor(content);
    const existing = this.notes.get(path);
    this.notes.set(path, { content, etag, lastModified: "2026-01-01T00:00:00.000Z", metadata: existing?.metadata ?? {} });
    return etag;
  }

  remove(path: string): void {
    this.notes.delete(path);
  }

  /** Test helper: set an existing note's metadata (e.g. "source-modified"). No-op if the note does not exist. */
  setMetadata(path: string, metadata: Record<string, string>): void {
    const existing = this.notes.get(path);
    if (!existing) return;
    this.notes.set(path, { ...existing, metadata });
  }

  /** Alias for `set`, named to match VaultStore.write. */
  async write(path: string, content: string): Promise<void> {
    this.set(path, content);
  }

  /** Alias for `remove`, named to match VaultStore.delete. */
  async delete(path: string): Promise<void> {
    this.remove(path);
  }

  async read(
    path: string,
  ): Promise<{ content: string; etag: string; size: number; lastModified: string; metadata: Record<string, string> } | null> {
    const note = this.notes.get(path);
    return note
      ? {
          content: note.content,
          etag: note.etag,
          size: Buffer.byteLength(note.content, "utf8"),
          lastModified: note.lastModified,
          metadata: note.metadata,
        }
      : null;
  }

  async exists(path: string): Promise<boolean> {
    return this.notes.has(path);
  }
}

class FakeIndexStore implements IndexerIndexStore {
  private sidecars = new Map<string, Sidecar>();
  private graph: Graph = { version: 1, notes: {} };
  private graphEtag: string | null = null;
  private lexical: MiniSearch<LexicalNoteInput> | null = null;
  private lexicalEtag: string | null = null;
  private tasks: TasksIndex | null = null;
  private tasksEtag: string | null = null;
  private counter = 0;
  /** Test hook: number of upcoming saveGraph calls that should throw. */
  failNextGraphSaves = 0;

  async getSidecar(path: string): Promise<Sidecar | null> {
    return this.sidecars.get(path) ?? null;
  }

  async putSidecar(sidecar: Sidecar): Promise<void> {
    this.sidecars.set(sidecar.path, sidecar);
  }

  async deleteSidecar(path: string): Promise<void> {
    this.sidecars.delete(path);
  }

  async loadGraph(): Promise<{ graph: Graph; etag: string | null }> {
    // Round-trip through JSON, like a real S3 gunzip+JSON.parse load: the
    // caller mutates its own draft, never our stored reference directly.
    return { graph: JSON.parse(JSON.stringify(this.graph)) as Graph, etag: this.graphEtag };
  }

  async saveGraph(graph: Graph, _ifMatch?: string | null): Promise<string> {
    if (this.failNextGraphSaves > 0) {
      this.failNextGraphSaves--;
      throw new Error("S3 5xx (fake)");
    }
    this.graph = graph;
    this.graphEtag = `graph-${++this.counter}`;
    return this.graphEtag;
  }

  async loadLexical(): Promise<{ index: MiniSearch<LexicalNoteInput> | null; etag: string | null }> {
    return { index: this.lexical, etag: this.lexicalEtag };
  }

  async saveLexical(index: MiniSearch<LexicalNoteInput>): Promise<string> {
    this.lexical = index;
    this.lexicalEtag = `lexical-${++this.counter}`;
    return this.lexicalEtag;
  }

  async loadTasks(): Promise<{ index: TasksIndex | null; etag: string | null }> {
    return { index: this.tasks, etag: this.tasksEtag };
  }

  async saveTasks(index: TasksIndex): Promise<string> {
    this.tasks = index;
    this.tasksEtag = `tasks-${++this.counter}`;
    return this.tasksEtag;
  }

  async withRetry<T>(fn: (attempt: number) => Promise<T>): Promise<T> {
    return fn(1);
  }
}

class FakeVectorStore {
  items = new Map<string, VectorItem>();
  putCalls: VectorItem[][] = [];
  deleteCalls: string[][] = [];

  async put(items: VectorItem[]): Promise<void> {
    this.putCalls.push(items);
    for (const item of items) this.items.set(item.id, item);
  }

  async delete(ids: string[]): Promise<void> {
    this.deleteCalls.push(ids);
    for (const id of ids) this.items.delete(id);
  }
}

interface TestDeps {
  deps: IndexerDeps;
  vault: FakeVaultStore;
  index: FakeIndexStore;
  vectors: FakeVectorStore;
  embedCalls: string[];
  publishCalls: Array<{ tenantId: string; payload: NoteChangedPayload }>;
  setEmbedImpl(fn: (texts: string[]) => Promise<number[][]>): void;
}

function createTestDeps(): TestDeps {
  const vault = new FakeVaultStore();
  const index = new FakeIndexStore();
  const vectors = new FakeVectorStore();
  const embedCalls: string[] = [];
  const publishCalls: Array<{ tenantId: string; payload: NoteChangedPayload }> = [];

  let embedImpl: (texts: string[]) => Promise<number[][]> = async (texts) =>
    texts.map((t) => [t.length, 1, 2]);

  const deps: IndexerDeps = {
    vault,
    index,
    vectors,
    embed: async (texts: string[]) => {
      embedCalls.push(...texts);
      return embedImpl(texts);
    },
    publish: async (tenantId, payload) => {
      publishCalls.push({ tenantId, payload });
    },
  };

  return {
    deps,
    vault,
    index,
    vectors,
    embedCalls,
    publishCalls,
    setEmbedImpl: (fn) => {
      embedImpl = fn;
    },
  };
}

function s3Body(records: Array<{ tenantId: string; path: string; eventName: string; vaultId?: string }>): string {
  return JSON.stringify({
    Records: records.map((r) => ({
      eventName: r.eventName,
      s3: { object: { key: `tenants/${r.tenantId}/vaults/${r.vaultId ?? "v1"}/vault/${r.path}`, eTag: "irrelevant" } },
    })),
  });
}

function sqsRecord(messageId: string, body: string): SQSRecord {
  return {
    messageId,
    receiptHandle: `receipt-${messageId}`,
    body,
    attributes: {
      ApproximateReceiveCount: "1",
      SentTimestamp: "0",
      SenderId: "test",
      ApproximateFirstReceiveTimestamp: "0",
    },
    messageAttributes: {},
    md5OfBody: "ignored",
    eventSource: "aws:sqs",
    eventSourceARN: "arn:aws:sqs:us-east-1:000000000000:test-queue",
    awsRegion: "us-east-1",
  };
}

function sqsEvent(records: SQSRecord[]): SQSEvent {
  return { Records: records };
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const ALPHA_V1 = `---
title: Alpha
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Section One

Alpha section one body text, long enough to clear the forty character merge threshold.

## Section Two

Alpha section two body text, long enough to clear the forty character merge threshold.
`;

const BETA_V1 = `---
title: Beta
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Section One

Beta section one body text, long enough to clear the forty character merge threshold.

## Section Two

Beta section two original body text, long enough to clear the merge threshold.
`;

const BETA_V2_EDITED = `---
title: Beta
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Section One

Beta section one body text, long enough to clear the forty character merge threshold.

## Section Two

Beta section two body text has been edited here, still long enough to clear the threshold.
`;

const GAMMA_TWO_SECTIONS = `---
title: Gamma
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Section One

Gamma section one body text, long enough to clear the forty character merge threshold.

## Section Two

Gamma section two body text, long enough to clear the forty character merge threshold.
`;

const GAMMA_ONE_SECTION = `---
title: Gamma
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Section One

Gamma section one body text, long enough to clear the forty character merge threshold.
`;

const DELTA_V1 = `---
title: Delta
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Only Section

Delta only-section body text, long enough to clear the forty character merge threshold.
`;

const NOTE_LINKING_TO_B = `---
title: LinksToB
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Reference

This note links to [[NoteB]] before NoteB has ever been indexed itself, here.
`;

const NOTE_B = `---
title: NoteB
---
Preamble text long enough to stand on its own as a chunk without merging away.

## About

NoteB's own section body text, long enough to clear the forty character merge threshold.
`;

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const SCOPE1: IndexScope = { tenantId: "tenant-1", vaultId: "v1" };
const SCOPE_T: IndexScope = { tenantId: "t", vaultId: "v1" };

describe("excerptOf", () => {
  it("truncates by code point so an emoji on the boundary is kept whole or dropped, never split", () => {
    const text = "a".repeat(299) + "\uD83D\uDFE2" + "tail";
    const ex = excerptOf(text);
    expect(Array.from(ex)).toHaveLength(300);
    expect(ex.endsWith("\uD83D\uDFE2")).toBe(true);
    const code = ex.charCodeAt(ex.length - 1);
    expect(code >= 0xd800 && code <= 0xdbff).toBe(false);
  });
});

describe("indexNote", () => {
  it("skips the Bedrock embed call when the sidecar's etag already matches the object", async () => {
    const t = createTestDeps();
    t.vault.set("Alpha.md", ALPHA_V1);

    const first = await indexNote(SCOPE1, "Alpha.md", t.deps);
    expect(first).toBe("indexed");
    const embedCallsAfterFirst = t.embedCalls.length;
    expect(embedCallsAfterFirst).toBeGreaterThan(0);

    const second = await indexNote(SCOPE1, "Alpha.md", t.deps);
    expect(second).toBe("unchanged");
    expect(t.embedCalls.length).toBe(embedCallsAfterFirst); // no additional embed calls
  });

  it("re-embeds exactly one chunk when only one section is edited", async () => {
    const t = createTestDeps();
    t.vault.set("Beta.md", BETA_V1);
    await indexNote(SCOPE1, "Beta.md", t.deps);

    t.embedCalls.length = 0;
    t.vectors.putCalls.length = 0;

    t.vault.set("Beta.md", BETA_V2_EDITED);
    const result = await indexNote(SCOPE1, "Beta.md", t.deps);

    expect(result).toBe("indexed");
    expect(t.embedCalls.length).toBe(1);
    const lastPut = t.vectors.putCalls.at(-1);
    expect(lastPut).toHaveLength(1);
  });

  it("deletes exactly one vector id when a heading is removed", async () => {
    const t = createTestDeps();
    t.vault.set("Gamma.md", GAMMA_TWO_SECTIONS);
    await indexNote(SCOPE1, "Gamma.md", t.deps);

    t.vectors.deleteCalls.length = 0;

    t.vault.set("Gamma.md", GAMMA_ONE_SECTION);
    const result = await indexNote(SCOPE1, "Gamma.md", t.deps);

    expect(result).toBe("indexed");
    const allDeletedIds = t.vectors.deleteCalls.flat();
    expect(allDeletedIds).toHaveLength(1);
  });

  it("resolves a wikilink to a note indexed later, once that note is indexed", async () => {
    const t = createTestDeps();
    t.vault.set("LinksToB.md", NOTE_LINKING_TO_B);
    await indexNote(SCOPE1, "LinksToB.md", t.deps);

    const afterFirst = await t.index.loadGraph();
    const linkAfterFirst = afterFirst.graph.notes["LinksToB.md"].outlinks.find((l) => l.target === "NoteB");
    expect(linkAfterFirst?.resolved).toBeNull();

    t.vault.set("NoteB.md", NOTE_B);
    await indexNote(SCOPE1, "NoteB.md", t.deps);

    const afterSecond = await t.index.loadGraph();
    const linkAfterSecond = afterSecond.graph.notes["LinksToB.md"].outlinks.find((l) => l.target === "NoteB");
    expect(linkAfterSecond?.resolved).toBe("NoteB.md");
  });
});

describe("removeNote", () => {
  it("removes sidecar/graph/lexical entries and publishes deleted", async () => {
    const t = createTestDeps();
    t.vault.set("Delta.md", DELTA_V1);
    await indexNote(SCOPE1, "Delta.md", t.deps);
    expect(await t.index.getSidecar("Delta.md")).not.toBeNull();

    await removeNote(SCOPE1, "Delta.md", t.deps);

    expect(await t.index.getSidecar("Delta.md")).toBeNull();

    const { graph } = await t.index.loadGraph();
    expect(graph.notes["Delta.md"]).toBeUndefined();

    const { index: lexical } = await t.index.loadLexical();
    expect(lexical?.has("Delta.md")).toBe(false);

    const lastPublish = t.publishCalls.at(-1);
    expect(lastPublish?.tenantId).toBe("tenant-1");
    expect(lastPublish?.payload).toMatchObject({ path: "Delta.md", kind: "deleted" });
  });
});

describe("handler", () => {
  it("removes a note end-to-end for an ObjectRemoved event", async () => {
    const t = createTestDeps();
    t.vault.set("Delta.md", DELTA_V1);
    await indexNote(SCOPE1, "Delta.md", t.deps);

    t.vault.remove("Delta.md");
    const testHandler = createHandler(() => t.deps);
    const event = sqsEvent([
      sqsRecord("m1", s3Body([{ tenantId: "tenant-1", path: "Delta.md", eventName: "ObjectRemoved:Delete" }])),
    ]);

    const res = await testHandler(event);
    expect(res).toEqual({ batchItemFailures: [] });
    expect(await t.index.getSidecar("Delta.md")).toBeNull();
    expect(t.publishCalls.at(-1)?.payload.kind).toBe("deleted");
  });

  it("ignores a key outside vault/ and a key without a .md extension", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);

    const body = JSON.stringify({
      Records: [
        { eventName: "ObjectCreated:Put", s3: { object: { key: "tenants/tenant-1/other/Note.md" } } },
        { eventName: "ObjectCreated:Put", s3: { object: { key: "tenants/tenant-1/vault/attachment.png" } } },
      ],
    });
    const event = sqsEvent([sqsRecord("m1", body)]);

    const res = await testHandler(event);
    expect(res).toEqual({ batchItemFailures: [] });
    expect(t.embedCalls).toHaveLength(0);
    expect(t.publishCalls).toHaveLength(0);
  });

  it("reports only the failing record's messageId in batchItemFailures", async () => {
    const t = createTestDeps();
    t.setEmbedImpl(async (texts) => {
      if (texts.some((text) => text.includes("Alpha section one"))) {
        throw new Error("Bedrock is down (fake)");
      }
      return texts.map((text) => [text.length, 1, 2]);
    });

    const testHandler = createHandler(() => t.deps);
    t.vault.set("Alpha.md", ALPHA_V1);
    t.vault.set("Delta.md", DELTA_V1);

    const event = sqsEvent([
      sqsRecord("fails", s3Body([{ tenantId: "tenant-1", path: "Alpha.md", eventName: "ObjectCreated:Put" }])),
      sqsRecord("succeeds", s3Body([{ tenantId: "tenant-1", path: "Delta.md", eventName: "ObjectCreated:Put" }])),
    ]);

    const res = await testHandler(event);
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: "fails" }]);

    // The other record still succeeded despite the first one's failure.
    expect(await t.index.getSidecar("Delta.md")).not.toBeNull();
    expect(await t.index.getSidecar("Alpha.md")).toBeNull();
  });

  it("ignores old-layout keys and keys outside vaults/<id>/vault/", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);

    const body = JSON.stringify({
      Records: [
        { eventName: "ObjectCreated:Put", s3: { object: { key: "tenants/tenant-1/vault/Note.md" } } },
        { eventName: "ObjectCreated:Put", s3: { object: { key: "tenants/tenant-1/vaults/v1/index/graph.json.gz" } } },
        { eventName: "ObjectCreated:Put", s3: { object: { key: "tenants/tenant-1/vaults/v1/vault/pic.png" } } },
      ],
    });
    const event = sqsEvent([sqsRecord("m1", body)]);

    const res = await testHandler(event);
    expect(res).toEqual({ batchItemFailures: [] });
    expect(t.embedCalls).toHaveLength(0);
    expect(t.publishCalls).toHaveLength(0);
    const { graph } = await t.index.loadGraph();
    expect(Object.keys(graph.notes)).toHaveLength(0); // nothing was indexed, so the fake's sidecars/graph stay empty
  });

  it("publishes the vault id with every note.changed payload", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);
    t.vault.set("Alpha.md", ALPHA_V1);

    await testHandler(
      sqsEvent([sqsRecord("m1", s3Body([{ tenantId: "tenant-1", path: "Alpha.md", eventName: "ObjectCreated:Put" }]))]),
    );
    expect(t.publishCalls.at(-1)?.payload).toMatchObject({ vault: "v1", kind: "created" });

    t.vault.remove("Alpha.md");
    await testHandler(
      sqsEvent([sqsRecord("m2", s3Body([{ tenantId: "tenant-1", path: "Alpha.md", eventName: "ObjectRemoved:Delete" }]))]),
    );
    expect(t.publishCalls.at(-1)?.payload).toMatchObject({ vault: "v1", kind: "deleted" });
  });

  it("passes both ids to depsFor", async () => {
    const t = createTestDeps();
    const depsFor = vi.fn(() => t.deps);

    await createHandler(depsFor)(
      sqsEvent([sqsRecord("m1", s3Body([{ tenantId: "tenant-1", path: "Note.md", eventName: "ObjectCreated:Put" }]))]),
    );

    expect(depsFor).toHaveBeenCalledWith("tenant-1", "v1");
  });
});

// ---------------------------------------------------------------------------
// Final-review fixes: I2 (sidecar last), I3 (moves keep backlinks), I4 (stale
// ObjectRemoved), link re-resolution.
// ---------------------------------------------------------------------------

const LINKS_TO_GODOT = `---
title: Thornrail
---
Preamble text long enough to stand on its own as a chunk without merging away.

## Engine

Thornrail is built on [[Godot]] and this line is long enough to be a chunk.
`;

const GODOT = `---
title: Godot
aliases: [Godot Engine]
---
Godot is an open-source game engine; this text is long enough to be a chunk.
`;

function removedEvent(tenantId: string, path: string, messageId = "rm"): SQSEvent {
  return sqsEvent([sqsRecord(messageId, s3Body([{ tenantId, path, eventName: "ObjectRemoved:Delete" }]))]);
}

function createdEvent(tenantId: string, path: string, messageId = "cr"): SQSEvent {
  return sqsEvent([sqsRecord(messageId, s3Body([{ tenantId, path, eventName: "ObjectCreated:Copy" }]))]);
}

async function backlinksTo(t: TestDeps, path: string): Promise<string[]> {
  const { buildBacklinks } = await import("../../src/core/links.js");
  const { graph } = await t.index.loadGraph();
  return buildBacklinks(graph)[path] ?? [];
}

describe("indexer: move_note (Created new, then Removed old) keeps backlinks (I3)", () => {
  it("re-resolves [[Godot]] to the new path once the old path is removed", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);
    t.vault.set("Projects/Thornrail.md", LINKS_TO_GODOT);
    t.vault.set("Resources/Godot.md", GODOT);
    await indexNote(SCOPE1, "Projects/Thornrail.md", t.deps);
    await indexNote(SCOPE1, "Resources/Godot.md", t.deps);
    expect(await backlinksTo(t, "Resources/Godot.md")).toEqual(["Projects/Thornrail.md"]);

    // move_note = CopyObject (to) then DeleteObject (from).
    t.vault.set("Engines/Godot.md", GODOT);
    t.vault.remove("Resources/Godot.md");

    expect((await testHandler(createdEvent("tenant-1", "Engines/Godot.md"))).batchItemFailures).toEqual([]);
    expect((await testHandler(removedEvent("tenant-1", "Resources/Godot.md"))).batchItemFailures).toEqual([]);

    const { graph } = await t.index.loadGraph();
    expect(graph.notes["Resources/Godot.md"]).toBeUndefined();
    const link = graph.notes["Projects/Thornrail.md"].outlinks.find((l) => l.target === "Godot");
    expect(link?.resolved).toBe("Engines/Godot.md");
    expect(await backlinksTo(t, "Engines/Godot.md")).toEqual(["Projects/Thornrail.md"]);
  });

  it("also keeps backlinks when the events arrive in the other order (Removed old, then Created new)", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);
    t.vault.set("Projects/Thornrail.md", LINKS_TO_GODOT);
    t.vault.set("Resources/Godot.md", GODOT);
    await indexNote(SCOPE1, "Projects/Thornrail.md", t.deps);
    await indexNote(SCOPE1, "Resources/Godot.md", t.deps);

    t.vault.set("Engines/Godot.md", GODOT);
    t.vault.remove("Resources/Godot.md");
    await testHandler(removedEvent("tenant-1", "Resources/Godot.md"));
    await testHandler(createdEvent("tenant-1", "Engines/Godot.md"));

    expect(await backlinksTo(t, "Engines/Godot.md")).toEqual(["Projects/Thornrail.md"]);
  });

  it("re-resolves a deleted note's backlinks to an alias match elsewhere instead of nulling them", async () => {
    const t = createTestDeps();
    t.vault.set("Projects/Thornrail.md", LINKS_TO_GODOT.replace("[[Godot]]", "[[Godot Engine]]"));
    t.vault.set("Resources/Godot Engine.md", GODOT.replace("aliases: [Godot Engine]", "aliases: []"));
    t.vault.set("Engines/Godot.md", GODOT);
    await indexNote(SCOPE1, "Projects/Thornrail.md", t.deps);
    await indexNote(SCOPE1, "Resources/Godot Engine.md", t.deps);
    await indexNote(SCOPE1, "Engines/Godot.md", t.deps);
    expect(await backlinksTo(t, "Resources/Godot Engine.md")).toEqual(["Projects/Thornrail.md"]);

    t.vault.remove("Resources/Godot Engine.md");
    await removeNote(SCOPE1, "Resources/Godot Engine.md", t.deps);

    // Falls back to the alias on Engines/Godot.md.
    expect(await backlinksTo(t, "Engines/Godot.md")).toEqual(["Projects/Thornrail.md"]);
  });

  it("lets a newly indexed exact-path match win over an existing basename resolution", async () => {
    const t = createTestDeps();
    t.vault.set("Projects/Thornrail.md", LINKS_TO_GODOT);
    t.vault.set("Deep/Nested/Godot.md", GODOT);
    await indexNote(SCOPE1, "Projects/Thornrail.md", t.deps);
    await indexNote(SCOPE1, "Deep/Nested/Godot.md", t.deps);
    expect(await backlinksTo(t, "Deep/Nested/Godot.md")).toEqual(["Projects/Thornrail.md"]);

    t.vault.set("Godot.md", GODOT);
    await indexNote(SCOPE1, "Godot.md", t.deps);
    expect(await backlinksTo(t, "Godot.md")).toEqual(["Projects/Thornrail.md"]);
  });
});

describe("indexer: stale ObjectRemoved (I4)", () => {
  it("ignores a Removed event for a key that exists again (delete then re-create)", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);
    t.vault.set("Delta.md", DELTA_V1);
    await indexNote(SCOPE1, "Delta.md", t.deps);
    const publishesBefore = t.publishCalls.length;
    const vectorsBefore = t.vectors.items.size;

    // The object still exists (it was re-created before this event was processed).
    const res = await testHandler(removedEvent("tenant-1", "Delta.md"));
    expect(res.batchItemFailures).toEqual([]);

    expect(await t.index.getSidecar("Delta.md")).not.toBeNull();
    const { graph } = await t.index.loadGraph();
    expect(graph.notes["Delta.md"]).toBeDefined();
    const { index: lexical } = await t.index.loadLexical();
    expect(lexical?.has("Delta.md")).toBe(true);
    expect(t.vectors.items.size).toBe(vectorsBefore);
    expect(t.publishCalls.length).toBe(publishesBefore);
  });
});

describe("indexer: sidecar is written last (I2)", () => {
  it("re-indexes fully on retry after a graph-save failure instead of reporting unchanged", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);
    t.vault.set("Alpha.md", ALPHA_V1);

    t.index.failNextGraphSaves = 1;
    const first = await testHandler(createdEvent("tenant-1", "Alpha.md", "first"));
    expect(first.batchItemFailures).toEqual([{ itemIdentifier: "first" }]);
    // No sidecar yet, so the retry cannot short-circuit.
    expect(await t.index.getSidecar("Alpha.md")).toBeNull();

    const retry = await testHandler(createdEvent("tenant-1", "Alpha.md", "retry"));
    expect(retry.batchItemFailures).toEqual([]);
    expect(await t.index.getSidecar("Alpha.md")).not.toBeNull();
    const { graph } = await t.index.loadGraph();
    expect(graph.notes["Alpha.md"]).toBeDefined();
    const { index: lexical } = await t.index.loadLexical();
    expect(lexical?.has("Alpha.md")).toBe(true);
  });

  it("indexes a note with malformed frontmatter instead of failing the record (I1)", async () => {
    const t = createTestDeps();
    const testHandler = createHandler(() => t.deps);
    t.vault.set("Broken.md", "---\ntitle: Foo: Bar\n---\nBody text that is long enough to be a chunk on its own.");
    const res = await testHandler(createdEvent("tenant-1", "Broken.md"));
    expect(res.batchItemFailures).toEqual([]);
    expect(await t.index.getSidecar("Broken.md")).not.toBeNull();
  });
});

describe("Query layer: graph fields, tasks index, schema backfill", () => {
  const NOTE = ["---", "title: Plan", "---", "# Plan", "", "## Today", "- [ ] write tests", "- [x] read spec", ""].join("\n");

  it("records size, modified, sourceModified and task counts on the graph note", async () => {
    const t = createTestDeps();
    t.vault.set("Plan.md", NOTE);
    t.vault.setMetadata("Plan.md", { "source-modified": "2025-05-05T05:05:05.000Z" });
    await indexNote(SCOPE_T, "Plan.md", t.deps);
    const { graph } = await t.index.loadGraph();
    expect(graph.notes["Plan.md"]).toMatchObject({
      size: Buffer.byteLength(NOTE, "utf8"),
      sourceModified: "2025-05-05T05:05:05.000Z",
      openTasks: 1,
      doneTasks: 1,
    });
    expect(typeof graph.notes["Plan.md"].modified).toBe("string");
  });

  it("writes the note's tasks into the tasks index and removes them when the note loses its checkboxes or is deleted", async () => {
    const t = createTestDeps();
    t.vault.set("Plan.md", NOTE);
    await indexNote(SCOPE_T, "Plan.md", t.deps);
    expect((await t.index.loadTasks()).index?.notes["Plan.md"]).toEqual([
      { line: 4, text: "write tests", done: false, heading: "Today", indent: 0 },
      { line: 5, text: "read spec", done: true, heading: "Today", indent: 0 },
    ]);
    await t.vault.write("Plan.md", "# Plan\n\nno tasks now\n");
    await indexNote(SCOPE_T, "Plan.md", t.deps);
    expect((await t.index.loadTasks()).index?.notes["Plan.md"]).toBeUndefined();
    expect((await t.index.loadGraph()).graph.notes["Plan.md"]).toMatchObject({ openTasks: 0, doneTasks: 0 });
    await t.vault.write("Plan.md", NOTE);
    await indexNote(SCOPE_T, "Plan.md", t.deps);
    await t.vault.delete("Plan.md");
    await removeNote(SCOPE_T, "Plan.md", t.deps);
    expect((await t.index.loadTasks()).index?.notes["Plan.md"]).toBeUndefined();
  });

  it("does not touch the tasks index for a note without checkboxes when it has no entry there", async () => {
    const t = createTestDeps();
    t.vault.set("Prose.md", "# Prose\n\nnothing to do\n");
    expect(await indexNote(SCOPE_T, "Prose.md", t.deps)).toBe("indexed");
    expect((await t.index.loadTasks()).etag).toBeNull();
  });

  it("stamps the sidecar with the current schema and short-circuits an unchanged note at that schema", async () => {
    const t = createTestDeps();
    t.vault.set("Plan.md", NOTE);
    expect(await indexNote(SCOPE_T, "Plan.md", t.deps)).toBe("indexed");
    expect((await t.index.getSidecar("Plan.md"))?.schemaVersion).toBe(CURRENT_SIDECAR_SCHEMA);
    expect(await indexNote(SCOPE_T, "Plan.md", t.deps)).toBe("unchanged");
  });

  it("reprocesses an old-schema sidecar with a matching etag without calling embed", async () => {
    const t = createTestDeps();
    t.vault.set("Plan.md", NOTE);
    await indexNote(SCOPE_T, "Plan.md", t.deps);
    const sidecar = (await t.index.getSidecar("Plan.md"))!;
    await t.index.putSidecar({ ...sidecar, schemaVersion: undefined });
    // Simulate a older graph note and no tasks index.
    const { graph, etag } = await t.index.loadGraph();
    const { size: _s, modified: _m, sourceModified: _sm, openTasks: _o, doneTasks: _d, ...old } = graph.notes["Plan.md"];
    graph.notes["Plan.md"] = old;
    await t.index.saveGraph(graph, etag);
    t.embedCalls.length = 0;
    const publishedBefore = t.publishCalls.length;

    expect(await indexNote(SCOPE_T, "Plan.md", t.deps)).toBe("indexed");
    expect(t.embedCalls).toHaveLength(0);
    // Content did not change, so no note.changed webhook fires during a backfill.
    expect(t.publishCalls.length).toBe(publishedBefore);
    expect((await t.index.loadGraph()).graph.notes["Plan.md"]).toMatchObject({ openTasks: 1, doneTasks: 1 });
    expect((await t.index.getSidecar("Plan.md"))?.schemaVersion).toBe(CURRENT_SIDECAR_SCHEMA);
  });
});

// ---------------------------------------------------------------------------
// Owner nudge (docs/adr/0013-owner-nudge.md)
// ---------------------------------------------------------------------------

describe("indexer: owner nudge", () => {
  const NUDGE_CONFIG: NudgeConfig = {
    url: "https://relay.example/nudge",
    token: "test-token",
    tenantId: "tenant-1",
    prefixes: ["Outbox/", "Reviews/"],
    tags: ["outbox/queued", "review/open"],
  };

  function note(tag: string | null, body = "Body text long enough to stand on its own as a chunk without merging away."): string {
    return `---\ntitle: T\n${tag === null ? "" : `tags: [${tag}]\n`}---\n${body}\n`;
  }

  /** Test deps whose nudge is the real nudger over an in-memory window (leading, one trailing, then coalesced). */
  function createNudgeTestDeps(opts: { failSend?: boolean } = {}) {
    const t = createTestDeps();
    const clock = { now: 1_000_000 };
    const sends: number[] = [];
    const scheduled: string[] = [];
    let windowEnd = 0;
    let trailing = false;
    const nudger = createNudger({
      loadConfig: async () => NUDGE_CONFIG,
      now: () => clock.now,
      claim: async (_tenantId, nowMs) => {
        if (windowEnd <= nowMs) {
          windowEnd = nowMs + NUDGE_WINDOW_MS;
          trailing = false;
          return { kind: "leading" };
        }
        if (!trailing) {
          trailing = true;
          return { kind: "trailing", delaySeconds: Math.ceil((windowEnd - nowMs) / 1000) };
        }
        return { kind: "coalesced" };
      },
      reopen: async (_tenantId, nowMs) => {
        windowEnd = nowMs + NUDGE_WINDOW_MS;
        trailing = false;
      },
      scheduleTrailing: async (tenantId) => {
        scheduled.push(tenantId);
      },
      send: async () => {
        sends.push(clock.now);
        if (opts.failSend) throw new Error("relay answered 502");
      },
    });
    t.deps.nudge = (tenantId, change) => nudger.noteChanged(tenantId, change);
    return { ...t, nudger, clock, sends, scheduled };
  }

  it("nudges when a note is created in a watched folder with the tag", async () => {
    const t = createNudgeTestDeps();
    t.vault.set("Outbox/hello.md", note("outbox/queued"));
    expect(await indexNote(SCOPE1, "Outbox/hello.md", t.deps)).toBe("indexed");
    expect(t.sends).toHaveLength(1);
  });

  it("nudges when an existing note is updated so that it carries the tag", async () => {
    const t = createNudgeTestDeps();
    t.vault.set("Reviews/question.md", note(null));
    await indexNote(SCOPE1, "Reviews/question.md", t.deps);
    expect(t.sends).toHaveLength(0);

    t.vault.set("Reviews/question.md", note("review/open"));
    expect(await indexNote(SCOPE1, "Reviews/question.md", t.deps)).toBe("indexed");
    expect(t.sends).toHaveLength(1);
  });

  it("nudges for a note moved into a watched folder (Created at the new key)", async () => {
    const t = createNudgeTestDeps();
    t.vault.set("Drafts/msg.md", note("outbox/queued"));
    await indexNote(SCOPE1, "Drafts/msg.md", t.deps);
    expect(t.sends).toHaveLength(0);

    t.vault.remove("Drafts/msg.md");
    t.vault.set("Outbox/msg.md", note("outbox/queued"));
    const testHandler = createHandler(() => t.deps, t.nudger);
    const res = await testHandler(
      sqsEvent([
        sqsRecord("m1", s3Body([{ tenantId: "tenant-1", path: "Outbox/msg.md", eventName: "ObjectCreated:Copy" }])),
        sqsRecord("m2", s3Body([{ tenantId: "tenant-1", path: "Drafts/msg.md", eventName: "ObjectRemoved:Delete" }])),
      ]),
    );
    expect(res).toEqual({ batchItemFailures: [] });
    expect(t.sends).toHaveLength(1);
  });

  it("does not nudge for other folders, a missing tag, a handled tag or an inline-only tag", async () => {
    const t = createNudgeTestDeps();
    const cases: Array<[string, string]> = [
      ["Projects/tagged.md", note("outbox/queued")],
      ["Outbox/untagged.md", note(null)],
      ["Outbox/delivered.md", note("outbox/delivered")],
      ["Reviews/answered.md", note("review/answered")],
      ["Reviews/inline.md", note(null, "Mentions #review/open in the body only, long enough to be a chunk of its own.")],
    ];
    for (const [path, content] of cases) {
      t.vault.set(path, content);
      expect(await indexNote(SCOPE1, path, t.deps)).toBe("indexed");
    }
    expect(t.sends).toHaveLength(0);
    expect(t.scheduled).toHaveLength(0);
  });

  it("does not nudge when an answered review is saved (open -> answered)", async () => {
    const t = createNudgeTestDeps();
    t.vault.set("Reviews/q.md", note("review/open"));
    await indexNote(SCOPE1, "Reviews/q.md", t.deps);
    t.clock.now += NUDGE_WINDOW_MS + 1;
    t.vault.set("Reviews/q.md", note("review/answered"));
    await indexNote(SCOPE1, "Reviews/q.md", t.deps);
    expect(t.sends).toHaveLength(1);
  });

  it("does not nudge for another tenant's notes", async () => {
    const t = createNudgeTestDeps();
    t.vault.set("Outbox/hello.md", note("outbox/queued"));
    await indexNote({ tenantId: "tenant-2", vaultId: "v1" }, "Outbox/hello.md", t.deps);
    expect(t.sends).toHaveLength(0);
  });

  it("does not nudge for a redelivered event, a schema backfill or a delete", async () => {
    const t = createNudgeTestDeps();
    t.vault.set("Outbox/hello.md", note("outbox/queued"));
    await indexNote(SCOPE1, "Outbox/hello.md", t.deps);
    t.clock.now += NUDGE_WINDOW_MS + 1;

    expect(await indexNote(SCOPE1, "Outbox/hello.md", t.deps)).toBe("unchanged");

    const sidecar = await t.index.getSidecar("Outbox/hello.md");
    await t.index.putSidecar({ ...sidecar!, schemaVersion: CURRENT_SIDECAR_SCHEMA - 1 });
    expect(await indexNote(SCOPE1, "Outbox/hello.md", t.deps)).toBe("indexed");

    t.vault.remove("Outbox/hello.md");
    await removeNote(SCOPE1, "Outbox/hello.md", t.deps);

    expect(t.sends).toHaveLength(1);
    expect(t.scheduled).toHaveLength(0);
  });

  it("coalesces a burst of writes into one immediate nudge and one queued follow-up", async () => {
    const t = createNudgeTestDeps();
    const testHandler = createHandler(() => t.deps, t.nudger);
    for (let i = 0; i < 8; i++) {
      t.vault.set(`Outbox/burst-${i}.md`, note("outbox/queued", `Burst note number ${i}, long enough to stand on its own as a chunk.`));
    }
    const res = await testHandler(
      sqsEvent(
        Array.from({ length: 8 }, (_, i) =>
          sqsRecord(`m${i}`, s3Body([{ tenantId: "tenant-1", path: `Outbox/burst-${i}.md`, eventName: "ObjectCreated:Put" }])),
        ),
      ),
    );
    expect(res).toEqual({ batchItemFailures: [] });
    expect(t.sends).toHaveLength(1);
    expect(t.scheduled).toEqual(["tenant-1"]);

    // The follow-up arrives on the same queue once the window has passed.
    t.clock.now += NUDGE_WINDOW_MS;
    const followUp = await testHandler(sqsEvent([sqsRecord("n1", trailingMessageBody("tenant-1"))]));
    expect(followUp).toEqual({ batchItemFailures: [] });
    expect(t.sends).toHaveLength(2);
    expect(t.embedCalls).toHaveLength(8);
  });

  it("still indexes the note and reports no failed record when the relay call fails", async () => {
    const t = createNudgeTestDeps({ failSend: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    t.vault.set("Outbox/hello.md", note("outbox/queued"));
    const testHandler = createHandler(() => t.deps, t.nudger);
    const res = await testHandler(
      sqsEvent([sqsRecord("m1", s3Body([{ tenantId: "tenant-1", path: "Outbox/hello.md", eventName: "ObjectCreated:Put" }]))]),
    );
    expect(res).toEqual({ batchItemFailures: [] });
    expect(t.sends).toHaveLength(1);
    expect((await t.index.getSidecar("Outbox/hello.md"))?.tags).toEqual(["outbox/queued"]);
    expect(t.publishCalls.at(-1)?.payload.kind).toBe("created");

    // A failing follow-up does not fail its record either.
    const followUp = await testHandler(sqsEvent([sqsRecord("n1", trailingMessageBody("tenant-1"))]));
    expect(followUp).toEqual({ batchItemFailures: [] });
  });

  it("still indexes the note when the nudge dependency itself throws", async () => {
    const t = createTestDeps();
    vi.spyOn(console, "error").mockImplementation(() => {});
    t.deps.nudge = async () => {
      throw new Error("broken nudger");
    };
    t.vault.set("Outbox/hello.md", note("outbox/queued"));
    expect(await indexNote(SCOPE1, "Outbox/hello.md", t.deps)).toBe("indexed");
    expect(await t.index.getSidecar("Outbox/hello.md")).not.toBeNull();
  });

  it("is off by default: deps without a nudge and the default handler make no nudge calls", async () => {
    const t = createTestDeps();
    t.vault.set("Outbox/hello.md", note("outbox/queued"));
    const testHandler = createHandler(() => t.deps);
    const res = await testHandler(
      sqsEvent([
        sqsRecord("m1", s3Body([{ tenantId: "tenant-1", path: "Outbox/hello.md", eventName: "ObjectCreated:Put" }])),
        sqsRecord("n1", trailingMessageBody("tenant-1")),
      ]),
    );
    expect(res).toEqual({ batchItemFailures: [] });
    expect(await t.index.getSidecar("Outbox/hello.md")).not.toBeNull();
  });
});
