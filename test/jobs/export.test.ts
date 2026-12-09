import { randomBytes } from "node:crypto";
import { PassThrough, Readable } from "node:stream";
import yauzl from "yauzl";
import { describe, expect, it } from "vitest";
import { exportVault, type ExportSource } from "../../src/jobs/export.js";
import type { JobCounts } from "../../src/core/types.js";

function fakeSource(
  objects: Array<{ path: string; size: number; lastModified: string; body: string; metadata?: Record<string, string> }>,
): ExportSource {
  return {
    async listObjects() {
      return objects.map(({ path, size, lastModified }) => ({ path, size, lastModified }));
    },
    async getObjectStream(_kind, path) {
      const object = objects.find((o) => o.path === path);
      if (!object) return null;
      return { body: Readable.from([Buffer.from(object.body, "utf8")]), metadata: object.metadata ?? {} };
    },
  };
}

function openZipFromBuffer(buffer: Buffer): Promise<yauzl.ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) reject(err ?? new Error("failed to open zip"));
      else resolve(zipfile);
    });
  });
}

function readAllEntries(zipfile: yauzl.ZipFile): Promise<yauzl.Entry[]> {
  return new Promise((resolve, reject) => {
    const entries: yauzl.Entry[] = [];
    zipfile.on("error", reject);
    zipfile.on("end", () => resolve(entries));
    zipfile.on("entry", (entry) => {
      entries.push(entry);
      zipfile.readEntry();
    });
    zipfile.readEntry();
  });
}

async function buildZipBuffer(
  source: ExportSource,
  onProgress?: (counts: JobCounts) => Promise<void>,
): Promise<{ counts: JobCounts; buffer: Buffer }> {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on("data", (chunk: Buffer) => chunks.push(chunk));
  const counts = await exportVault(source, out, onProgress);
  return { counts, buffer: Buffer.concat(chunks) };
}

describe("exportVault", () => {
  it("packs every vault object into a zip, preserving source-modified dates", async () => {
    const noteDate = "2025-06-15T12:30:04.000Z";
    const otherNoteDate = "2025-06-16T08:00:00.000Z";
    const source = fakeSource([
      { path: "a.md", size: 5, lastModified: "2024-01-01T00:00:00Z", body: "hello", metadata: { "source-modified": noteDate } },
      {
        path: "Projects/b.md",
        size: 6,
        lastModified: "2024-01-01T00:00:00Z",
        body: "world!",
        metadata: { "source-modified": otherNoteDate },
      },
      { path: "img.png", size: 7, lastModified: "2024-02-02T00:00:00Z", body: "pngdata" },
    ]);

    const { counts, buffer } = await buildZipBuffer(source);

    expect(counts).toEqual<JobCounts>({ files: 3, notes: 2, attachments: 1, skipped: 0, bytes: 5 + 6 + 7 });

    const zipfile = await openZipFromBuffer(buffer);
    const entries = await readAllEntries(zipfile);
    const names = entries.map((e) => e.fileName).sort();
    expect(names).toEqual(["Projects/b.md", "a.md", "img.png"]);

    const noteEntry = entries.find((e) => e.fileName === "a.md")!;
    const gotDate = noteEntry.getLastModDate({ timezone: "UTC" });
    expect(Math.abs(gotDate.getTime() - new Date(noteDate).getTime())).toBeLessThanOrEqual(2000);

    const otherNoteEntry = entries.find((e) => e.fileName === "Projects/b.md")!;
    const gotOtherDate = otherNoteEntry.getLastModDate({ timezone: "UTC" });
    expect(Math.abs(gotOtherDate.getTime() - new Date(otherNoteDate).getTime())).toBeLessThanOrEqual(2000);

    // The attachment has no source-modified metadata, so it falls back to lastModified.
    const pngEntry = entries.find((e) => e.fileName === "img.png")!;
    const gotPngDate = pngEntry.getLastModDate({ timezone: "UTC" });
    expect(Math.abs(gotPngDate.getTime() - new Date("2024-02-02T00:00:00Z").getTime())).toBeLessThanOrEqual(2000);
  });

  it("handles an empty vault", async () => {
    const { counts, buffer } = await buildZipBuffer(fakeSource([]));
    expect(counts).toEqual<JobCounts>({ files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 });

    const zipfile = await openZipFromBuffer(buffer);
    const entries = await readAllEntries(zipfile);
    expect(entries).toHaveLength(0);
  });

  it("calls onProgress with the final counts", async () => {
    const source = fakeSource([{ path: "a.md", size: 1, lastModified: "2024-01-01T00:00:00Z", body: "x" }]);
    const progress: JobCounts[] = [];
    const { counts } = await buildZipBuffer(source, async (c) => {
      progress.push({ ...c });
    });
    expect(progress.length).toBeGreaterThan(0);
    expect(progress.at(-1)).toEqual(counts);
  });

  it("rejects when reading a vault object fails", async () => {
    const source: ExportSource = {
      async listObjects() {
        return [{ path: "a.md", size: 1, lastModified: "2024-01-01T00:00:00Z" }];
      },
      async getObjectStream() {
        throw new Error("s3 read failed");
      },
    };
    const out = new PassThrough();
    out.resume();
    await expect(exportVault(source, out)).rejects.toThrow("s3 read failed");
  });
});

/** Rejects with "timed out" after `ms`, so a hang fails the test with a clear message. */
function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms))]);
}

describe("exportVault against real S3 behaviour", () => {
  // Each GetObject body holds one of the S3 client's 50 pooled sockets until
  // it is fully read, and the export's multipart upload shares that client.
  // Fetching every object up front (archiver only queues the streams) pins
  // every socket on unread bodies; the upload's UploadPart then waits for a
  // socket while the archive waits for the upload: a deadlock on a real
  // vault with a few hundred attachments.
  it("keeps only a small, bounded number of object bodies open at once", async () => {
    let open = 0;
    let maxOpen = 0;
    const objects = Array.from({ length: 60 }, (_, i) => ({ path: `n${String(i).padStart(2, "0")}.md`, size: 4096, lastModified: "2024-01-01T00:00:00Z" }));
    const source: ExportSource = {
      async listObjects() {
        return objects;
      },
      async getObjectStream() {
        open += 1;
        maxOpen = Math.max(maxOpen, open);
        const body = Readable.from([Buffer.alloc(4096, 97)]);
        body.once("close", () => {
          open -= 1;
        });
        return { body, metadata: {} };
      },
    };
    const { counts } = await buildZipBuffer(source);
    expect(counts.files).toBe(60);
    expect(maxOpen).toBeLessThanOrEqual(8);
  });

  it("rejects instead of hanging when the output stream dies mid-export (the upload failed)", async () => {
    const objects = Array.from({ length: 20 }, (_, i) => ({ path: `a${i}.png`, size: 256 * 1024, lastModified: "2024-01-01T00:00:00Z" }));
    const source: ExportSource = {
      async listObjects() {
        return objects;
      },
      async getObjectStream() {
        return { body: Readable.from([randomBytes(256 * 1024)]), metadata: {} }; // incompressible, like real attachments
      },
    };
    const out = new PassThrough(); // nobody reads it, like an Upload that has given up
    setTimeout(() => out.destroy(new Error("upload failed: AccessDenied")), 50);
    await expect(within(exportVault(source, out), 5000)).rejects.toThrow("upload failed: AccessDenied");
  });

  it("skips folder-marker keys (ending in /) instead of appending them as directories", async () => {
    const source = fakeSource([
      { path: "Projects/", size: 0, lastModified: "2024-01-01T00:00:00Z", body: "" },
      { path: "Projects/a.md", size: 1, lastModified: "2024-01-01T00:00:00Z", body: "x" },
    ]);
    const { counts, buffer } = await within(buildZipBuffer(source), 5000);
    expect(counts.files).toBe(1);
    const entries = await readAllEntries(await openZipFromBuffer(buffer));
    expect(entries.map((e) => e.fileName)).toEqual(["Projects/a.md"]);
  });
});
