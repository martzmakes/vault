import {
  DeleteVectorsCommand,
  PutVectorsCommand,
  QueryVectorsCommand,
  S3VectorsClient,
} from "@aws-sdk/client-s3vectors";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { VectorStore, type VectorItem, sanitizeMetadata } from "../../src/aws/vectors.js";

const vectorsMock = mockClient(S3VectorsClient);

beforeEach(() => {
  vectorsMock.reset();
  process.env.VECTOR_BUCKET = "test-vector-bucket";
});

function store(): VectorStore {
  return new VectorStore("matt", "v1", { vectors: new S3VectorsClient({}) });
}

function makeItems(n: number): VectorItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `chunk-${i}`,
    vector: [i, i + 1],
    metadata: { path: "a.md", headingPath: "A", tags: ["x"], excerpt: "..." },
  }));
}

describe("VectorStore.put", () => {
  it("sends PutVectors with the tenant index name and batches at 100", async () => {
    vectorsMock.on(PutVectorsCommand).resolves({});

    await store().put(makeItems(250));

    const calls = vectorsMock.commandCalls(PutVectorsCommand);
    expect(calls).toHaveLength(3);
    expect(calls[0]!.args[0].input.indexName).toBe("t-matt");
    expect(calls[0]!.args[0].input.vectorBucketName).toBe("test-vector-bucket");
    expect(calls[0]!.args[0].input.vectors).toHaveLength(100);
    expect(calls[1]!.args[0].input.vectors).toHaveLength(100);
    expect(calls[2]!.args[0].input.vectors).toHaveLength(50);

    const firstVector = calls[0]!.args[0].input.vectors![0]!;
    expect(firstVector).toEqual({
      key: "v1:chunk-0",
      data: { float32: [0, 1] },
      metadata: { path: "a.md", headingPath: "A", tags: ["x"], excerpt: "...", vault: "v1" },
    });
  });

  it("does nothing for an empty array", async () => {
    vectorsMock.on(PutVectorsCommand).resolves({});
    await store().put([]);
    expect(vectorsMock.commandCalls(PutVectorsCommand)).toHaveLength(0);
  });

  it("drops an empty tags array from metadata rather than sending it", async () => {
    vectorsMock.on(PutVectorsCommand).resolves({});

    const items: VectorItem[] = [
      { id: "chunk-0", vector: [0, 1], metadata: { path: "a.md", headingPath: "A", tags: [], excerpt: "..." } },
    ];
    await store().put(items);

    const call = vectorsMock.commandCalls(PutVectorsCommand)[0]!.args[0].input;
    const sentVector = call.vectors![0]!;
    expect(sentVector.metadata).toEqual({ path: "a.md", headingPath: "A", excerpt: "...", vault: "v1" });
    expect(sentVector.metadata).not.toHaveProperty("tags");
  });

  it("keeps a non-empty tags array in metadata", async () => {
    vectorsMock.on(PutVectorsCommand).resolves({});

    const items: VectorItem[] = [
      { id: "chunk-0", vector: [0, 1], metadata: { path: "a.md", headingPath: "A", tags: ["a"], excerpt: "..." } },
    ];
    await store().put(items);

    const call = vectorsMock.commandCalls(PutVectorsCommand)[0]!.args[0].input;
    const sentVector = call.vectors![0]!;
    expect(sentVector.metadata).toEqual({ path: "a.md", headingPath: "A", tags: ["a"], excerpt: "...", vault: "v1" });
  });

  it("prefixes keys with the vault id and stamps vault metadata on put", async () => {
    vectorsMock.on(PutVectorsCommand).resolves({});

    await store().put([{ id: "c_1", vector: [1, 0], metadata: { path: "A.md", headingPath: "", tags: ["t"], excerpt: "e" } }]);

    const input = vectorsMock.commandCalls(PutVectorsCommand)[0]!.args[0].input;
    expect(input.vectors![0]).toMatchObject({ key: "v1:c_1", metadata: { path: "A.md", vault: "v1" } });
  });
});

describe("sanitizeMetadata", () => {
  it("strips lone surrogates left by a UTF-16 slice so S3 Vectors accepts the metadata", () => {
    const cut = "plan \uD83D\uDFE2 quality".slice(0, 6); // ends in a lone high surrogate
    expect(cut.charCodeAt(cut.length - 1)).toBe(0xd83d);
    const out = sanitizeMetadata({ path: "a.md", headingPath: "h", tags: ["ok", "\uDFE2"], excerpt: cut, vault: "v1" }) as Record<string, unknown>;
    expect(out.excerpt).toBe("plan ");
    expect(out.tags).toEqual(["ok"]);
    expect(JSON.stringify(out)).not.toMatch(/\\ud83d|\\udfe2/i);
  });
  it("keeps whole emoji", () => {
    const out = sanitizeMetadata({ path: "a.md", headingPath: "Thursday \uD83D\uDFE2", tags: [], excerpt: "x", vault: "v1" }) as Record<string, unknown>;
    expect(out.headingPath).toBe("Thursday \uD83D\uDFE2");
  });
});

describe("VectorStore.delete", () => {
  it("sends DeleteVectors in batches of 100, with keys prefixed by the vault id", async () => {
    vectorsMock.on(DeleteVectorsCommand).resolves({});

    const ids = Array.from({ length: 150 }, (_, i) => `chunk-${i}`);
    await store().delete(ids);

    const calls = vectorsMock.commandCalls(DeleteVectorsCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.args[0].input.keys).toHaveLength(100);
    expect(calls[0]!.args[0].input.keys![0]).toBe("v1:chunk-0");
    expect(calls[1]!.args[0].input.keys).toHaveLength(50);
    expect(calls[0]!.args[0].input.indexName).toBe("t-matt");
  });

  it("does nothing for an empty array", async () => {
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    await store().delete([]);
    expect(vectorsMock.commandCalls(DeleteVectorsCommand)).toHaveLength(0);
  });

  it("prefixes keys on delete", async () => {
    vectorsMock.on(DeleteVectorsCommand).resolves({});
    await store().delete(["c_1", "c_2"]);
    expect(vectorsMock.commandCalls(DeleteVectorsCommand)[0]!.args[0].input.keys).toEqual(["v1:c_1", "v1:c_2"]);
  });
});

describe("VectorStore.query", () => {
  it("sends QueryVectors with topK, returnMetadata: true, returnDistance: true, converts distance to score, strips the vault prefix", async () => {
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: [
        { key: "v1:chunk-0", distance: 0.2, metadata: { path: "a.md", headingPath: "A", tags: [], excerpt: "...", vault: "v1" } },
      ],
      distanceMetric: "cosine",
    });

    const result = await store().query([1, 2, 3], 5);

    const call = vectorsMock.commandCalls(QueryVectorsCommand)[0]!.args[0].input;
    expect(call.indexName).toBe("t-matt");
    expect(call.topK).toBe(5);
    expect(call.queryVector).toEqual({ float32: [1, 2, 3] });
    expect(call.returnMetadata).toBe(true);
    expect(call.returnDistance).toBe(true);
    expect(call.filter).toEqual({ vault: "v1" });

    expect(result).toEqual([
      { id: "chunk-0", score: 0.8, metadata: { path: "a.md", headingPath: "A", tags: [], excerpt: "...", vault: "v1" } },
    ]);
  });

  it("passes an optional path filter through, combined with the vault filter via $and", async () => {
    vectorsMock.on(QueryVectorsCommand).resolves({ vectors: [], distanceMetric: "cosine" });

    await store().query([1], 3, { path: "Projects/a.md" });

    const call = vectorsMock.commandCalls(QueryVectorsCommand)[0]!.args[0].input;
    expect(call.filter).toEqual({ $and: [{ vault: "v1" }, { path: "Projects/a.md" }] });
  });

  it("defaults tags to [] when metadata omits it (as happens for untagged notes)", async () => {
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: [{ key: "v1:chunk-0", distance: 0.2, metadata: { path: "a.md", headingPath: "A", excerpt: "..." } }],
      distanceMetric: "cosine",
    });

    const result = await store().query([1, 2, 3], 5);

    expect(result).toEqual([
      { id: "chunk-0", score: 0.8, metadata: { path: "a.md", headingPath: "A", tags: [], excerpt: "...", vault: "v1" } },
    ]);
  });

  it("always filters queries by vault, combining with path through $and", async () => {
    vectorsMock.on(QueryVectorsCommand).resolves({
      vectors: [{ key: "v1:c_9", distance: 0.1, metadata: { path: "A.md", headingPath: "", tags: [], excerpt: "x", vault: "v1" } }],
    });
    const plain = await store().query([1, 0], 5);
    expect(vectorsMock.commandCalls(QueryVectorsCommand)[0]!.args[0].input.filter).toEqual({ vault: "v1" });
    expect(plain[0]!.id).toBe("c_9");

    await store().query([1, 0], 5, { path: "A.md" });
    expect(vectorsMock.commandCalls(QueryVectorsCommand)[1]!.args[0].input.filter).toEqual({
      $and: [{ vault: "v1" }, { path: "A.md" }],
    });
  });
});
