// Zip import core (import/export jobs). No AWS calls here: `sink` is injected so this
// module is testable without S3, and the jobs handler wires a real
// VaultStore-backed sink. See docs/specs/2026-10-03-m3b-import-export-design.md
// section 4.
import { open as openZipFile, type Entry, type ZipFile } from "yauzl";
import { normalizeVaultPath } from "../core/paths.js";
import type { JobCounts } from "../core/types.js";
import { contentTypeFor } from "./content-types.js";
import { MAX_NOTE_BYTES } from "./limits.js";

const WRITE_CONCURRENCY = 8;
const PROGRESS_EVERY = 100;
// Caps how many bytes of already-read (but not yet written) entries may sit
// in the write pool at once, in addition to WRITE_CONCURRENCY's count cap.
// Without this, 8 concurrent attachments near the Pro plan's 500 MB
// maxFileSizeBytes cap (lib/plans.ts) would hold up to ~4 GB of Buffers at
// once -- double JobsFunction's 2048 MB memory (lib/stack.ts) -- and crash
// the Lambda on an entirely legitimate large-attachment import, not just an
// adversarial one. A single entry larger than this budget is still allowed
// through alone (see waitForSlot below) so it can never deadlock.
const MAX_BUFFERED_WRITE_BYTES = 256 * 1024 * 1024;

export interface ZipEntryInfo {
  name: string;
  size: number;
  isDirectory: boolean;
  mtime: Date;
}

export type EntryDecision =
  | { kind: "note" | "attachment"; path: string }
  | { kind: "skip"; reason: "directory" | "macosx" | "dotfile" | "invalid-path" | "too-large" | "text-only" };

/**
 * The root folder every FILE entry sits under, or null when there is none
 * (a single top-level file, or files under more than one top-level folder).
 * Directory-only entries (names ending in "/") are ignored for this decision.
 */
export function commonRoot(names: string[]): string | null {
  // A zip made by compressing a vault folder wraps everything in that folder
  // ("MyVault/Notes/a.md"). Strip the wrapper only when it is a vault folder,
  // i.e. it carries a `.obsidian/` directory; a zip of one plain folder
  // ("Projects/a.md") keeps its folder, because that is what the person packed.
  let root: string | null = null;
  let hasObsidianDir = false;
  for (const raw of names) {
    const name = raw.replace(/\\/g, "/");
    const segments = name.split("/");
    if (segments.length >= 2 && segments[1] === ".obsidian") hasObsidianDir = true;
    if (name.endsWith("/")) continue; // directory entry, ignored
    // macOS Finder zips add resource-fork cruft under __MACOSX/ (and .DS_Store);
    // those entries are skipped later anyway, so they must not veto the root.
    if (segments.some((segment) => segment === "__MACOSX" || segment.startsWith("."))) continue;
    const slash = name.indexOf("/");
    if (slash <= 0) return null; // fewer than two segments
    const segment = name.slice(0, slash + 1);
    if (root === null) {
      root = segment;
    } else if (root !== segment) {
      return null;
    }
  }
  return root !== null && hasObsidianDir ? root : null;
}

export function decideEntry(
  entry: ZipEntryInfo,
  root: string | null,
  rules: { textOnly: boolean; maxFileSizeBytes: number; maxNoteBytes: number },
): EntryDecision {
  const name = entry.name.replace(/\\/g, "/");

  if (entry.isDirectory || name.endsWith("/")) {
    return { kind: "skip", reason: "directory" };
  }

  const segments = name.split("/");
  if (segments.some((segment) => segment === "__MACOSX")) {
    return { kind: "skip", reason: "macosx" };
  }
  // ".." is a path-traversal segment, not a dotfile -- it falls through to
  // the invalid-path check below (normalizeVaultPath rejects it).
  if (segments.some((segment) => segment.startsWith(".") && segment !== "..")) {
    return { kind: "skip", reason: "dotfile" };
  }

  let stripped = name;
  if (root !== null) {
    if (!stripped.startsWith(root)) {
      return { kind: "skip", reason: "invalid-path" };
    }
    stripped = stripped.slice(root.length);
  }

  let path: string;
  try {
    path = normalizeVaultPath(stripped);
  } catch {
    return { kind: "skip", reason: "invalid-path" };
  }

  if (path.toLowerCase().endsWith(".md")) {
    if (entry.size > rules.maxNoteBytes) {
      return { kind: "skip", reason: "too-large" };
    }
    return { kind: "note", path };
  }

  if (rules.textOnly) {
    return { kind: "skip", reason: "text-only" };
  }
  if (entry.size > rules.maxFileSizeBytes) {
    return { kind: "skip", reason: "too-large" };
  }
  return { kind: "attachment", path };
}

export interface ImportSink {
  putObject(kind: "vault", path: string, body: Buffer, contentType: string, metadata: Record<string, string>): Promise<unknown>;
}

export interface ImportResult {
  counts: JobCounts;
  textOnly: boolean;
}

function openZip(path: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    openZipFile(path, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) reject(err ?? new Error("failed to open zip"));
      else resolve(zipfile);
    });
  });
}

/** Drives a lazy-entries ZipFile from end to end, awaiting `onEntry` for each
 * entry before requesting the next one (keeps reads strictly sequential). */
function walkEntries(zipfile: ZipFile, onEntry: (entry: Entry) => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    zipfile.on("error", fail);
    zipfile.on("end", () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    zipfile.on("entry", (entry: Entry) => {
      onEntry(entry)
        .then(() => {
          if (!settled) zipfile.readEntry();
        })
        .catch(fail);
    });
    zipfile.readEntry();
  });
}

function openReadStream(zipfile: ZipFile, entry: Entry): Promise<NodeJS.ReadableStream> {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (err, stream) => {
      if (err || !stream) reject(err ?? new Error("failed to open entry stream"));
      else resolve(stream);
    });
  });
}

/** Thrown by `bufferStream` when a stream's actual bytes exceed `maxBytes`,
 * even though the zip's declared `uncompressedSize` (what `decideEntry`
 * checked to accept the entry) stayed under the same limit. yauzl never
 * verifies a central-directory size field against what its entry's deflate
 * stream actually produces, so a crafted zip can declare a small size and
 * still inflate far beyond it -- a classic zip bomb. */
export class EntryTooLargeError extends Error {}

/** Buffers `stream` into memory, aborting (destroying the stream and
 * rejecting with `EntryTooLargeError`) the moment more than `maxBytes` has
 * actually been read, so a lie in the zip's declared size costs at most one
 * entry's worth of memory instead of an unbounded amount. The "error"
 * listener is deliberately never removed (only guarded by `settled`): once
 * we `destroy()` a mid-decompression zlib stream it may still emit a
 * trailing "error" (e.g. a premature-close from zlib), and an "error" event
 * with zero listeners crashes the process, not just this promise. */
export function bufferStream(stream: NodeJS.ReadableStream, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        stream.removeListener("data", onData);
        stream.removeListener("end", onEnd);
        (stream as NodeJS.ReadableStream & { destroy?: (err?: Error) => void }).destroy?.();
        reject(new EntryTooLargeError(`entry exceeded ${maxBytes} bytes while decompressing`));
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    };
    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

/**
 * A bounded pool of concurrent async tasks (importZip's attachment/note
 * writes), limited by both a task count and a total "size" (bytes) budget
 * of tasks in flight at once. `wait` never blocks on an empty pool, so a
 * single task larger than `maxBytes` still runs alone instead of
 * deadlocking -- see importZip's WRITE_CONCURRENCY / MAX_BUFFERED_WRITE_BYTES
 * and the comment on that constant. Exported so its backpressure behaviour
 * can be unit-tested with small numbers, independent of those production
 * constants.
 */
export class BufferedTaskPool {
  private readonly active = new Set<Promise<void>>();
  private bufferedSize = 0;
  private pendingError: unknown;

  constructor(
    private readonly maxCount: number,
    private readonly maxBytes: number,
  ) {}

  get hasError(): boolean {
    return this.pendingError !== undefined;
  }

  /** Waits until there is room for a task of `size` -- either a free count
   * slot or enough byte budget -- but returns immediately when the pool is
   * currently empty, however large `size` is. */
  async wait(size: number): Promise<void> {
    while (this.active.size > 0 && (this.active.size >= this.maxCount || this.bufferedSize + size > this.maxBytes)) {
      await Promise.race(this.active);
    }
  }

  /** Adds `task` (already started) to the pool, counting `size` toward the
   * byte budget until it settles. A task's rejection is captured (the first
   * one wins) rather than thrown here, so `drain` can surface it once. */
  track(size: number, task: Promise<void>): void {
    this.bufferedSize += size;
    const wrapped: Promise<void> = task
      .catch((err: unknown) => {
        if (this.pendingError === undefined) this.pendingError = err;
      })
      .then(() => {
        this.bufferedSize -= size;
        this.active.delete(wrapped);
      });
    this.active.add(wrapped);
  }

  /** Waits for every tracked task to settle, then rethrows the first
   * captured rejection, if any. */
  async drain(): Promise<void> {
    await Promise.all(this.active);
    if (this.pendingError !== undefined) throw this.pendingError;
  }
}

export async function importZip(
  zipPath: string,
  sink: ImportSink,
  rules: { textOnly: boolean; maxFileSizeBytes: number },
  onProgress?: (counts: JobCounts) => Promise<void>,
): Promise<ImportResult> {
  // Pass 1: collect every entry name to decide whether there is a common root.
  const names: string[] = [];
  const namesZip = await openZip(zipPath);
  await walkEntries(namesZip, async (entry) => {
    names.push(entry.fileName);
  });
  const root = commonRoot(names);

  // Pass 2: decide and extract.
  const counts: JobCounts = { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 };
  const pool = new BufferedTaskPool(WRITE_CONCURRENCY, MAX_BUFFERED_WRITE_BYTES);

  const extractZip = await openZip(zipPath);
  await walkEntries(extractZip, async (entry) => {
    if (pool.hasError) return; // stop doing new work once something failed

    const info: ZipEntryInfo = {
      name: entry.fileName,
      size: entry.uncompressedSize,
      isDirectory: entry.fileName.endsWith("/"),
      // Prefers the Info-ZIP extended timestamp (UTC, exact) when the zip has one;
      // the DOS-time fallback is read as UTC so results do not depend on the host TZ.
      mtime: entry.getLastModDate({ timezone: "UTC" }),
    };
    const decision = decideEntry(info, root, {
      textOnly: rules.textOnly,
      maxFileSizeBytes: rules.maxFileSizeBytes,
      maxNoteBytes: MAX_NOTE_BYTES,
    });

    if (decision.kind === "skip") {
      counts.skipped += 1;
      return;
    }

    // The declared uncompressedSize decideEntry just checked is the zip's
    // own metadata, not a verified fact -- cap the real read at the same
    // limit so a lying entry (zip bomb) is skipped instead of buffered
    // without bound.
    const stream = await openReadStream(extractZip, entry);
    const maxBytes = decision.kind === "note" ? MAX_NOTE_BYTES : rules.maxFileSizeBytes;
    let body: Buffer;
    try {
      body = await bufferStream(stream, maxBytes);
    } catch (err) {
      if (err instanceof EntryTooLargeError) {
        counts.skipped += 1;
        return;
      }
      throw err;
    }

    counts.files += 1;
    counts.bytes += body.length;
    if (decision.kind === "note") counts.notes += 1;
    else counts.attachments += 1;

    await pool.wait(body.length);
    const metadata = { "source-modified": info.mtime.toISOString() };
    const contentType = contentTypeFor(decision.path);
    pool.track(body.length, sink.putObject("vault", decision.path, body, contentType, metadata).then(() => undefined));

    if (onProgress && counts.files % PROGRESS_EVERY === 0) {
      await onProgress({ ...counts });
    }
  });

  await pool.drain();

  if (onProgress) {
    await onProgress({ ...counts });
  }

  return { counts, textOnly: rules.textOnly };
}
