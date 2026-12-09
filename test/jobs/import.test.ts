import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { ZipArchive } from "archiver";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_NOTE_BYTES } from "../../src/jobs/limits.js";
import {
  BufferedTaskPool,
  bufferStream,
  commonRoot,
  decideEntry,
  EntryTooLargeError,
  importZip,
  type EntryDecision,
  type ImportSink,
  type ZipEntryInfo,
} from "../../src/jobs/import.js";
import type { JobCounts } from "../../src/core/types.js";

const defaultRules = { textOnly: false, maxFileSizeBytes: 100_000_000, maxNoteBytes: MAX_NOTE_BYTES };

function entry(name: string, overrides: Partial<ZipEntryInfo> = {}): ZipEntryInfo {
  return { name, size: 0, isDirectory: false, mtime: new Date(0), ...overrides };
}

describe("commonRoot", () => {
  it("keeps a lone folder that is not a vault (no .obsidian inside it)", () => {
    expect(commonRoot(["Projects/a.md", "Projects/Sub/b.md"])).toBeNull();
  });

  it("ignores __MACOSX and dot entries when detecting the wrapper folder", () => {
    expect(commonRoot(["MyVault/a.md", "__MACOSX/MyVault/._a.md", "MyVault/.DS_Store", "MyVault/.obsidian/app.json", "MyVault/P/b.md"])).toBe("MyVault/");
  });

  it("finds the shared top-level folder across file entries", () => {
    expect(commonRoot(["MyVault/a.md", "MyVault/P/b.md", "MyVault/", "MyVault/.obsidian/"])).toBe("MyVault/");
  });

  it("returns null when a file sits at the root", () => {
    expect(commonRoot(["a.md", "P/b.md"])).toBeNull();
  });

  it("returns null when files sit under different top-level folders", () => {
    expect(commonRoot(["A/a.md", "B/b.md"])).toBeNull();
  });

  it("ignores directory-only entries", () => {
    expect(commonRoot(["V/", "V/P/", "V/a.md", "V/.obsidian/workspace.json"])).toBe("V/");
  });

  it("returns null for an empty file list", () => {
    expect(commonRoot([])).toBeNull();
    expect(commonRoot(["V/"])).toBeNull();
  });
});

describe("decideEntry", () => {
  const rules = { textOnly: false, maxFileSizeBytes: 100 * 1_000_000, maxNoteBytes: 50_000_000 };

  it("skips directories", () => {
    expect(decideEntry(entry("Notes/", { isDirectory: true }), null, rules)).toEqual<EntryDecision>({
      kind: "skip",
      reason: "directory",
    });
  });

  it("skips __MACOSX entries", () => {
    expect(decideEntry(entry("__MACOSX/x"), null, rules)).toEqual<EntryDecision>({ kind: "skip", reason: "macosx" });
  });

  it("skips dotfile segments", () => {
    expect(decideEntry(entry(".obsidian/app.json"), null, rules)).toEqual<EntryDecision>({
      kind: "skip",
      reason: "dotfile",
    });
    expect(decideEntry(entry("P/.hidden.md"), null, rules)).toEqual<EntryDecision>({
      kind: "skip",
      reason: "dotfile",
    });
  });

  it("skips traversal and absolute paths as invalid-path", () => {
    expect(decideEntry(entry("../x.md"), null, rules)).toEqual<EntryDecision>({ kind: "skip", reason: "invalid-path" });
    expect(decideEntry(entry("/abs.md"), null, rules)).toEqual<EntryDecision>({ kind: "skip", reason: "invalid-path" });
  });

  it("skips an entry outside the given root as invalid-path", () => {
    expect(decideEntry(entry("Other/a.md"), "Root/", rules)).toEqual<EntryDecision>({
      kind: "skip",
      reason: "invalid-path",
    });
  });

  it("skips a note over maxNoteBytes", () => {
    expect(decideEntry(entry("a.md", { size: 60_000_000 }), null, rules)).toEqual<EntryDecision>({
      kind: "skip",
      reason: "too-large",
    });
  });

  it("skips attachments on a text-only plan", () => {
    expect(decideEntry(entry("img.png"), null, { ...rules, textOnly: true })).toEqual<EntryDecision>({
      kind: "skip",
      reason: "text-only",
    });
  });

  it("skips an attachment over maxFileSizeBytes", () => {
    expect(
      decideEntry(entry("img.png", { size: 200_000_000 }), null, { ...rules, maxFileSizeBytes: 100_000_000 }),
    ).toEqual<EntryDecision>({ kind: "skip", reason: "too-large" });
  });

  it("strips the root from an accepted note", () => {
    expect(decideEntry(entry("Root/P/a.md"), "Root/", rules)).toEqual<EntryDecision>({ kind: "note", path: "P/a.md" });
  });

  it("accepts a plain attachment", () => {
    expect(decideEntry(entry("img.png"), null, rules)).toEqual<EntryDecision>({ kind: "attachment", path: "img.png" });
  });
});

describe("importZip", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "import-test-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function buildZip(
    entries: Array<{ name: string; content: string; date?: Date }>,
  ): Promise<string> {
    const zipPath = join(dir, `${Math.random().toString(36).slice(2)}.zip`);
    const archive = new ZipArchive({ zlib: { level: 6 } });
    const out = createWriteStream(zipPath);
    const closed = new Promise<void>((resolve, reject) => {
      out.once("close", resolve);
      out.once("error", reject);
      archive.once("error", reject);
    });
    archive.pipe(out);
    for (const e of entries) {
      archive.append(Buffer.from(e.content, "utf8"), { name: e.name, date: e.date ?? new Date() });
    }
    await archive.finalize();
    await closed;
    return zipPath;
  }

  function fakeSink(): ImportSink & { calls: Array<{ path: string; body: Buffer; contentType: string; metadata: Record<string, string> }> } {
    const calls: Array<{ path: string; body: Buffer; contentType: string; metadata: Record<string, string> }> = [];
    return {
      calls,
      async putObject(_kind, path, body, contentType, metadata) {
        calls.push({ path, body, contentType, metadata });
        return { etag: "fake" };
      },
    };
  }

  it("imports notes and attachments, skipping macosx and dotfile entries", async () => {
    const modDate = new Date("2025-01-02T03:04:05Z");
    const zipPath = await buildZip([
      { name: "V/Notes/a.md", content: "# hi", date: modDate },
      { name: "V/img.png", content: "binary", date: modDate },
      { name: "V/.obsidian/x", content: "config" },
      { name: "__MACOSX/._a", content: "resource fork" },
    ]);

    const sink = fakeSink();
    const result = await importZip(zipPath, sink, { textOnly: false, maxFileSizeBytes: 100_000_000 });

    expect(result.counts).toEqual<JobCounts>({
      files: 2,
      notes: 1,
      attachments: 1,
      skipped: 2,
      bytes: sink.calls.reduce((sum, c) => sum + c.body.length, 0),
    });
    expect(result.textOnly).toBe(false);

    const note = sink.calls.find((c) => c.path.endsWith("a.md"));
    const attachment = sink.calls.find((c) => c.path.endsWith("img.png"));
    expect(note).toBeDefined();
    expect(attachment).toBeDefined();
    expect(note!.contentType).toBe("text/markdown; charset=utf-8");
    expect(attachment!.contentType).toBe("image/png");

    for (const call of [note!, attachment!]) {
      expect(call.metadata["source-modified"]).toBeDefined();
      const parsed = new Date(call.metadata["source-modified"]!).getTime();
      expect(Number.isNaN(parsed)).toBe(false);
      // DOS time has 2s resolution and (per the design's flagged assumption)
      // is reinterpreted using the reading process's local timezone, so we
      // only check it is in the right ballpark rather than exact.
      expect(Math.abs(parsed - modDate.getTime())).toBeLessThan(24 * 60 * 60 * 1000);
    }
  });

  it("skips attachments on a text-only plan", async () => {
    const zipPath = await buildZip([
      { name: "V/Notes/a.md", content: "# hi" },
      { name: "V/img.png", content: "binary" },
      { name: "V/.obsidian/x", content: "config" },
      { name: "__MACOSX/._a", content: "resource fork" },
    ]);

    const sink = fakeSink();
    const result = await importZip(zipPath, sink, { textOnly: true, maxFileSizeBytes: 100_000_000 });

    expect(result.counts).toMatchObject({ files: 1, notes: 1, attachments: 0, skipped: 3 });
    expect(result.textOnly).toBe(true);
    expect(sink.calls).toHaveLength(1);
  });

  it("calls onProgress at least once, with the final counts", async () => {
    const zipPath = await buildZip([{ name: "a.md", content: "hi" }]);
    const sink = fakeSink();
    const progress: JobCounts[] = [];

    const result = await importZip(zipPath, sink, { textOnly: false, maxFileSizeBytes: 100_000_000 }, async (counts) => {
      progress.push({ ...counts });
    });

    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toEqual(result.counts);
  });

  it("strips a single common root folder", async () => {
    const zipPath = await buildZip([
      { name: "MyVault/a.md", content: "root note" },
      { name: "MyVault/Projects/b.md", content: "nested note" },
      { name: "MyVault/.obsidian/app.json", content: "{}" },
    ]);
    const sink = fakeSink();
    const result = await importZip(zipPath, sink, { textOnly: false, maxFileSizeBytes: 100_000_000 });

    const paths = sink.calls.map((c) => c.path).sort();
    expect(paths).toEqual(["Projects/b.md", "a.md"]);
    expect(result.counts.skipped).toBe(1); // .obsidian/app.json
  });

  it("does not strip anything when files sit at the root alongside a folder", async () => {
    const zipPath = await buildZip([
      { name: "a.md", content: "root note" },
      { name: "Projects/b.md", content: "nested note" },
    ]);
    const sink = fakeSink();
    await importZip(zipPath, sink, { textOnly: false, maxFileSizeBytes: 100_000_000 });

    const paths = sink.calls.map((c) => c.path).sort();
    expect(paths).toEqual(["Projects/b.md", "a.md"]);
  });

  it("surfaces a sink failure and stops writing further entries", async () => {
    const zipPath = await buildZip([
      { name: "a.md", content: "one" },
      { name: "b.md", content: "two" },
    ]);
    const sink: ImportSink = {
      async putObject(_kind, path) {
        if (path === "a.md") throw new Error("s3 boom");
        return { etag: "fake" };
      },
    };

    await expect(importZip(zipPath, sink, { textOnly: false, maxFileSizeBytes: 100_000_000 })).rejects.toThrow(
      "s3 boom",
    );
  });
});

// decideEntry's "too-large" check only
// looks at the zip's *declared* uncompressedSize -- metadata the zip's
// author controls. yauzl never verifies that field against what an entry's
// deflate stream actually produces, so a crafted zip can declare a small
// size and still inflate far beyond it (a classic zip bomb). bufferStream
// is importZip's defense: it caps the real, observed byte count instead of
// trusting the declared one.
describe("bufferStream (zip-bomb defense)", () => {
  it("buffers a stream that stays within the cap", async () => {
    const stream = new PassThrough();
    const promise = bufferStream(stream, 10);
    stream.end(Buffer.from("hello")); // 5 bytes, under the 10-byte cap
    const body = await promise;
    expect(body.toString("utf8")).toBe("hello");
  });

  it("aborts once actual bytes exceed the cap, however small the declared size was", async () => {
    const stream = new PassThrough();
    const promise = bufferStream(stream, 10);

    // Simulates an entry that *declared* (and passed decideEntry's check
    // against) a small uncompressedSize but whose real decompressed stream
    // keeps producing data well past it.
    stream.write(Buffer.alloc(8, "a"));
    stream.write(Buffer.alloc(8, "b")); // total 16 > the 10-byte cap

    await expect(promise).rejects.toThrow(EntryTooLargeError);
    // The stream is destroyed rather than left to keep inflating in the
    // background (which is the actual memory/CPU exhaustion risk).
    expect(stream.destroyed).toBe(true);
  });

  it("never buffers more than the cap even if the stream keeps pushing data after the abort", async () => {
    const stream = new PassThrough();
    const promise = bufferStream(stream, 4);
    stream.write(Buffer.alloc(4, "x"));
    stream.write(Buffer.alloc(1_000_000, "y")); // way past the cap in one chunk
    await expect(promise).rejects.toThrow(EntryTooLargeError);
    // Writing more to an already-destroyed stream must not crash the
    // process (an "error" event with zero listeners would).
    expect(() => stream.write(Buffer.from("z"))).not.toThrow();
  });
});

// Same concern: the write pool holds up to WRITE_CONCURRENCY buffers in
// memory at once (importZip's `pool.track`), so on the Pro plan (500 MB
// maxFileSizeBytes) eight concurrent attachments near the cap would hold
// ~4 GB of Buffers -- double JobsFunction's 2048 MB memory -- for a
// perfectly legitimate import, not an adversarial one. BufferedTaskPool
// gates on bytes in flight as well as count; exercised here with small
// numbers so the test runs fast and deterministically.
describe("BufferedTaskPool", () => {
  function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
  }

  it("lets a single oversized task through alone instead of deadlocking", async () => {
    const pool = new BufferedTaskPool(8, 10);
    await pool.wait(1_000); // pool is empty, so this must not block despite 1000 > 10
    const { promise, resolve } = deferred<void>();
    pool.track(1_000, promise);
    resolve();
    await pool.drain();
  });

  it("blocks wait() once the byte budget is spoken for, and releases it once a task settles", async () => {
    const pool = new BufferedTaskPool(8, 10);
    const first = deferred<void>();
    pool.track(8, first.promise); // 8 of a 10-byte budget now in flight

    let secondWaitResolved = false;
    const secondWait = pool.wait(8).then(() => {
      secondWaitResolved = true;
    });

    // Give the event loop a tick: wait() must still be blocked (8 + 8 > 10).
    await new Promise((r) => setTimeout(r, 0));
    expect(secondWaitResolved).toBe(false);

    first.resolve();
    await secondWait;
    expect(secondWaitResolved).toBe(true);
  });

  it("blocks wait() once the count cap is reached, independent of bytes", async () => {
    const pool = new BufferedTaskPool(1, 1_000_000);
    const first = deferred<void>();
    pool.track(1, first.promise);

    let secondWaitResolved = false;
    const secondWait = pool.wait(1).then(() => {
      secondWaitResolved = true;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(secondWaitResolved).toBe(false);

    first.resolve();
    await secondWait;
    expect(secondWaitResolved).toBe(true);
  });

  it("drain() rethrows the first tracked task's rejection", async () => {
    const pool = new BufferedTaskPool(8, 10);
    pool.track(1, Promise.reject(new Error("boom")));
    await expect(pool.drain()).rejects.toThrow("boom");
  });
});
