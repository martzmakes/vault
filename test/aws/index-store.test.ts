import { gunzipSync, gzip, gzipSync } from "node:zlib";
import { promisify } from "node:util";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { IndexStore } from "../../src/aws/index-store.js";
import { buildLexicalIndex } from "../../src/core/lexical.js";
import { noteId } from "../../src/core/paths.js";
import type { Graph, Sidecar } from "../../src/core/types.js";

const gzipAsync = promisify(gzip);

const s3Mock = mockClient(S3Client);

beforeEach(() => {
  s3Mock.reset();
  process.env.BUCKET = "test-bucket";
});

function store(): IndexStore {
  return new IndexStore("matt", "v1", { s3: new S3Client({}) });
}

function bodyOf(text: string): { transformToString: () => Promise<string> } {
  return { transformToString: async () => text };
}

function gzBodyOf(buf: Buffer): { transformToByteArray: () => Promise<Uint8Array> } {
  return { transformToByteArray: async () => new Uint8Array(buf) };
}

describe("IndexStore sidecars", () => {
  it("putSidecar writes to notes/{noteId}.json and getSidecar reads it back", async () => {
    const sidecar: Sidecar = {
      path: "Projects/a.md",
      etag: "abc",
      title: "A",
      aliases: [],
      tags: [],
      frontmatter: {},
      headings: [],
      outlinks: [],
      attachments: [],
      chunks: [],
      indexedAt: new Date().toISOString(),
    };

    s3Mock.on(PutObjectCommand).resolves({});
    await store().putSidecar(sidecar);

    const putCall = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(putCall.Key).toBe(`tenants/matt/vaults/v1/index/notes/${noteId("Projects/a.md")}.json`);
    expect(putCall.ContentType).toBe("application/json");

    s3Mock.on(GetObjectCommand).resolves({ Body: bodyOf(JSON.stringify(sidecar)) as never });
    const loaded = await store().getSidecar("Projects/a.md");
    expect(loaded).toEqual(sidecar);

    const getCall = s3Mock.commandCalls(GetObjectCommand)[0]!.args[0].input;
    expect(getCall.Key).toBe(`tenants/matt/vaults/v1/index/notes/${noteId("Projects/a.md")}.json`);
  });

  it("getSidecar returns null when missing", async () => {
    s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error("nf"), { name: "NoSuchKey" }));
    await expect(store().getSidecar("missing.md")).resolves.toBeNull();
  });

  it("deleteSidecar deletes the note's sidecar key", async () => {
    s3Mock.on(DeleteObjectCommand).resolves({});
    await store().deleteSidecar("Projects/a.md");
    const call = s3Mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input;
    expect(call.Key).toBe(`tenants/matt/vaults/v1/index/notes/${noteId("Projects/a.md")}.json`);
  });
});

describe("IndexStore graph", () => {
  it("loadGraph returns an empty graph and null etag when missing", async () => {
    s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error("nf"), { name: "NoSuchKey" }));
    const result = await store().loadGraph();
    expect(result).toEqual({ graph: { version: 1, notes: {} }, etag: null });
  });

  it("round-trips a gzipped graph through saveGraph and loadGraph", async () => {
    const graph: Graph = {
      version: 1,
      notes: {
        "a.md": { path: "a.md", title: "A", aliases: [], tags: [], headings: [], outlinks: [] },
      },
    };

    s3Mock.on(PutObjectCommand).resolves({ ETag: '"graph-etag"' });
    const newEtag = await store().saveGraph(graph, null);
    expect(newEtag).toBe("graph-etag");

    const putCall = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(putCall.Key).toBe("tenants/matt/vaults/v1/index/graph.json.gz");
    expect(putCall.IfNoneMatch).toBe("*");
    expect(putCall.IfMatch).toBeUndefined();

    // The body sent to S3 must actually be gzip and gunzip back to the graph JSON.
    const sentBody = putCall.Body as Buffer;
    const gunzipped = gunzipSync(sentBody);
    expect(JSON.parse(gunzipped.toString("utf-8"))).toEqual(graph);

    s3Mock.on(GetObjectCommand).resolves({
      ETag: '"graph-etag"',
      Body: gzBodyOf(gzipSync(Buffer.from(JSON.stringify(graph), "utf-8"))) as never,
    });
    const loaded = await store().loadGraph();
    expect(loaded).toEqual({ graph, etag: "graph-etag" });
  });

  it("saveGraph sends IfMatch when ifMatch is a string", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"v2"' });
    await store().saveGraph({ version: 1, notes: {} }, "v1");
    const putCall = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(putCall.IfMatch).toBe("v1");
    expect(putCall.IfNoneMatch).toBeUndefined();
  });

  it("headGraphEtag returns null when missing, and the stripped etag otherwise", async () => {
    s3Mock.on(HeadObjectCommand).rejects(Object.assign(new Error("nf"), { name: "NotFound" }));
    await expect(store().headGraphEtag()).resolves.toBeNull();

    s3Mock.on(HeadObjectCommand).resolves({ ETag: '"h1"' });
    await expect(store().headGraphEtag()).resolves.toBe("h1");
  });
});

describe("IndexStore lexical", () => {
  it("round-trips a gzipped MiniSearch index through saveLexical and loadLexical", async () => {
    const index = buildLexicalIndex([
      { path: "a.md", title: "A", aliases: [], tags: [], headings: [], body: "hello world" },
    ]);

    s3Mock.on(PutObjectCommand).resolves({ ETag: '"lex-etag"' });
    const etag = await store().saveLexical(index, null);
    expect(etag).toBe("lex-etag");

    const putCall = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(putCall.Key).toBe("tenants/matt/vaults/v1/index/lexical.json.gz");

    const sentBody = putCall.Body as Buffer;
    const serialized = gunzipSync(sentBody).toString("utf-8");

    s3Mock.on(GetObjectCommand).resolves({
      ETag: '"lex-etag"',
      Body: gzBodyOf(gzipSync(Buffer.from(serialized, "utf-8"))) as never,
    });
    const loaded = await store().loadLexical();
    expect(loaded.etag).toBe("lex-etag");
    expect(loaded.index?.search("hello")).toHaveLength(1);
  });

  it("loadLexical returns null index and null etag when missing", async () => {
    s3Mock.on(GetObjectCommand).rejects(Object.assign(new Error("nf"), { name: "NoSuchKey" }));
    const result = await store().loadLexical();
    expect(result).toEqual({ index: null, etag: null });
  });
});

describe("IndexStore tasks", () => {
  it("loadTasks returns an empty result when the object does not exist, and the parsed index otherwise", async () => {
    s3Mock.on(GetObjectCommand, { Key: "tenants/matt/vaults/v1/index/tasks.json.gz" }).rejectsOnce(Object.assign(new Error("no"), { name: "NoSuchKey" }));
    expect(await store().loadTasks()).toEqual({ index: null, etag: null });
    const gz = await gzipAsync(Buffer.from(JSON.stringify({ version: 1, notes: { "A.md": [{ line: 1, text: "x", done: false, heading: null, indent: 0 }] } })));
    s3Mock.on(GetObjectCommand, { Key: "tenants/matt/vaults/v1/index/tasks.json.gz" }).resolves({ Body: { transformToByteArray: async () => new Uint8Array(gz) } as never, ETag: '"t1"' });
    expect(await store().loadTasks()).toEqual({ index: { version: 1, notes: { "A.md": [{ line: 1, text: "x", done: false, heading: null, indent: 0 }] } }, etag: "t1" });
  });

  it("saveTasks gzips the index and uses IfNoneMatch on first write, IfMatch after", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"t2"' });
    await store().saveTasks({ version: 1, notes: {} }, null);
    expect(s3Mock.commandCalls(PutObjectCommand)[0].args[0].input).toMatchObject({ Key: "tenants/matt/vaults/v1/index/tasks.json.gz", ContentType: "application/gzip", IfNoneMatch: "*" });
    await store().saveTasks({ version: 1, notes: {} }, "t2");
    expect(s3Mock.commandCalls(PutObjectCommand)[1].args[0].input).toMatchObject({ IfMatch: "t2" });
  });

  it("headTasksEtag returns the etag or null", async () => {
    s3Mock.on(HeadObjectCommand, { Key: "tenants/matt/vaults/v1/index/tasks.json.gz" }).resolves({ ETag: '"t3"' });
    expect(await store().headTasksEtag()).toBe("t3");
  });
});

describe("IndexStore.withRetry", () => {
  it("succeeds on the third attempt after two 412s", async () => {
    const fn = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error("conflict"), { $metadata: { httpStatusCode: 412 } }))
      .mockRejectedValueOnce(Object.assign(new Error("conflict"), { $metadata: { httpStatusCode: 412 } }))
      .mockResolvedValueOnce("ok");

    const result = await store().withRetry(fn, 5);
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("gives up after `attempts` retries and rethrows the last error", async () => {
    const err = Object.assign(new Error("still conflicting"), {
      name: "ConditionalRequestConflict",
      $metadata: { httpStatusCode: 409 },
    });
    const fn = vi.fn<(attempt: number) => Promise<string>>().mockRejectedValue(err);

    await expect(store().withRetry(fn, 5)).rejects.toThrow("still conflicting");
    expect(fn).toHaveBeenCalledTimes(5);
  });

  it("rethrows immediately on a non-retryable error", async () => {
    const fn = vi.fn<(attempt: number) => Promise<string>>().mockRejectedValue(new Error("boom"));
    await expect(store().withRetry(fn, 5)).rejects.toThrow("boom");
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
