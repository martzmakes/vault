// Zip export core (import/export jobs). `source` and `out` are injected so this module
// is testable without S3; the jobs handler wires a real VaultStore
// listing/stream as the source and an S3 multipart upload as `out`. See
// docs/specs/2026-10-03-m3b-import-export-design.md section 5.
import { ZipArchive, type ArchiverError } from "archiver";
import type { Readable, Writable } from "node:stream";
import type { JobCounts } from "../core/types.js";

const PROGRESS_EVERY = 100;
/**
 * How many object bodies may be fetched ahead of the archive. Each open
 * GetObject body pins one of the S3 client's pooled sockets (50 by default)
 * until it has been read to the end, and the export's multipart upload sends
 * its parts through that same client. Fetching every object up front (the
 * archive only queues the streams) would pin every socket on unread bodies,
 * leaving UploadPart waiting for a socket while the archive waits for the
 * upload: a deadlock. A small window keeps GetObject latency overlapped
 * without ever starving the upload.
 */
export const EXPORT_PREFETCH = 8;

export interface ExportSource {
  listObjects(): Promise<Array<{ path: string; size: number; lastModified: string }>>;
  getObjectStream(kind: "vault", path: string): Promise<{ body: Readable; metadata: Record<string, string> } | null>;
}

/**
 * Streams every vault object into a zip written to `out`. Rejects (never
 * hangs) when anything fails: listing or reading an object, the archive
 * itself, or `out` erroring or closing before the zip is finished (the
 * caller's upload gave up). On failure the archive is detached from `out`
 * (so a half-written zip is never ended as if complete) and every object
 * body still open is destroyed, releasing its socket.
 */
export async function exportVault(
  source: ExportSource,
  out: Writable,
  onProgress?: (counts: JobCounts) => Promise<void>,
): Promise<JobCounts> {
  // A key ending in "/" is a zero-byte folder marker (S3 console, other
  // tools), not a file; archiver would treat it as a directory entry and
  // never read its body.
  const objects = (await source.listObjects()).filter((object) => object.path !== "" && !object.path.endsWith("/"));
  const counts: JobCounts = { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 };
  const archive = new ZipArchive({ zlib: { level: 6 } });

  /** Bodies appended to the archive whose entry has not been written yet, oldest first. */
  const inFlight: Readable[] = [];
  let wakeLoop: (() => void) | null = null;
  let failure: Error | null = null;
  let outFinished = false;
  let rejectFailed: (err: Error) => void = () => undefined;
  const failed = new Promise<never>((_, reject) => {
    rejectFailed = reject;
  });
  failed.catch(() => undefined); // observed through `guard` below

  const fail = (err: Error): void => {
    if (failure) return;
    failure = err;
    archive.unpipe(out);
    archive.abort();
    for (const body of inFlight.splice(0)) body.destroy();
    rejectFailed(err);
  };
  /** Settles with `promise`, or rejects as soon as the export has failed. */
  const guard = <T>(promise: Promise<T>): Promise<T> => Promise.race([promise, failed]);

  const finished = new Promise<void>((resolve) => {
    out.once("finish", () => {
      outFinished = true;
      resolve();
    });
  });
  out.on("error", (err: Error) => fail(err));
  out.once("close", () => {
    if (!outFinished) fail(new Error("export output closed before the zip was finished"));
  });
  archive.on("error", fail);
  archive.on("warning", (err: ArchiverError) => {
    if (err.code !== "ENOENT") fail(err);
  });
  archive.on("entry", () => {
    inFlight.shift();
    wakeLoop?.();
  });

  archive.pipe(out);

  for (const object of objects) {
    while (inFlight.length >= EXPORT_PREFETCH) {
      await guard(
        new Promise<void>((resolve) => {
          wakeLoop = resolve;
        }),
      );
      wakeLoop = null;
    }

    const got = await guard(source.getObjectStream("vault", object.path));
    if (!got) continue;
    if (failure) {
      got.body.destroy();
      throw failure;
    }

    const date = new Date(got.metadata["source-modified"] ?? object.lastModified);
    inFlight.push(got.body);
    archive.append(got.body, { name: object.path, date });

    counts.files += 1;
    counts.bytes += object.size;
    if (object.path.toLowerCase().endsWith(".md")) counts.notes += 1;
    else counts.attachments += 1;

    if (onProgress && counts.files % PROGRESS_EVERY === 0) {
      await guard(onProgress({ ...counts }));
    }
  }

  await guard(archive.finalize());
  await guard(finished);

  if (onProgress) {
    await onProgress({ ...counts });
  }

  return counts;
}
