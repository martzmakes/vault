// Pure helpers for the account page's Jobs card (import/export):
// an XHR-based upload with progress (uploadWithProgress, browser-only — not
// unit tested here, only by the Playwright suite), a generic settle-poll
// loop (pollJob), and a one-line human description of a job row
// (describeJob). No DOM beyond XMLHttpRequest/File, so pollJob/describeJob
// are exercised directly by test/app/jobs.test.ts.
import type { JobStatusResult, JobSummary } from "../shared/types.js";

/** Maximum number of `fetchStatus` calls pollJob will make before giving up
 * and returning whatever the last poll saw (a stuck job then just stops
 * refreshing instead of polling forever). */
const MAX_POLLS = 600;

/** The vault path for an attachment upload from the folder prompt's answer:
 * surrounding whitespace and leading/trailing slashes are dropped, so
 * "Trips/" or "/Trips" (both natural to type) land in Trips/ instead of failing
 * normalizeVaultPath's "//" or absolute-path check server-side. An empty answer means
 * the vault root. Anything else (e.g. "../x") is left for the server to refuse. */
export function attachmentUploadPath(folderInput: string, fileName: string): string {
  const folder = folderInput.trim().replace(/^\/+|\/+$/g, "");
  return folder ? `${folder}/${fileName}` : fileName;
}

export interface UploadWithProgressOptions {
  url: string;
  method: "PUT" | "POST";
  /** POST only: the presigned POST policy's extra form fields
   * (from `begin_attachment_upload`), sent ahead of the file. */
  fields?: Record<string, string>;
  file: Blob;
  /** PUT only: the `Content-Type` header to send (the import/export job
   * upload always used "application/zip" — see account.ts's call site). A
   * POST never sets this header itself: the browser derives the multipart
   * boundary, and the file's content type rides along inside `fields`
   * instead (`begin_attachment_upload`'s presigned policy binds it). */
  contentType?: string;
  onProgress?: (fraction: number) => void;
}

/**
 * Uploads `file` to `url` with progress, reporting fractional progress
 * (0..1) via `onProgress` as the browser reports `upload.onprogress`
 * events. Resolves on any 2xx response, rejects (with the HTTP status) on
 * anything else or a network error.
 *
 * `method: "PUT"` is the original import/export job upload: the file is
 * sent as the raw body with a `Content-Type` header. `method: "POST"` is
 * the attachments presigned-POST upload: every `fields` entry is
 * appended to a `FormData` first, and the file LAST under the name "file"
 * (S3 requires the file field to come last), with no `Content-Type` header
 * set explicitly — the browser sets the multipart boundary itself.
 */
export function uploadWithProgress(opts: UploadWithProgressOptions): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(opts.method, opts.url);

    let body: Blob | FormData;
    if (opts.method === "POST") {
      const form = new FormData();
      for (const [key, value] of Object.entries(opts.fields ?? {})) form.append(key, value);
      form.append("file", opts.file);
      body = form;
    } else {
      xhr.setRequestHeader("Content-Type", opts.contentType ?? "application/zip");
      body = opts.file;
    }

    if (opts.onProgress) {
      const onProgress = opts.onProgress;
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) onProgress(event.loaded / event.total);
      };
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`upload failed with status ${xhr.status}`));
    };
    xhr.onerror = () => reject(new Error("upload failed"));
    xhr.send(body);
  });
}

/**
 * Calls `fetchStatus` (a thunk so the caller can close over whichever job
 * id/client it needs — `jobId` itself is carried only for callers that want
 * it in a log line) immediately, then every `intervalMs` until `isSettled`
 * returns true for the most recently fetched job, capping at `MAX_POLLS`
 * calls so a job that never settles (or a view that should have stopped
 * polling — see app/web/views/account.ts's renderToken check inside
 * `isSettled`) doesn't poll forever.
 */
export async function pollJob(
  fetchStatus: () => Promise<JobStatusResult>,
  jobId: string,
  intervalMs: number,
  isSettled: (job: JobStatusResult) => boolean,
): Promise<JobStatusResult> {
  void jobId; // carried for callers/log lines only; the thunk already knows which job
  let job = await fetchStatus();
  let polls = 1;
  while (!isSettled(job) && polls < MAX_POLLS) {
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
    job = await fetchStatus();
    polls += 1;
  }
  return job;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** One-line human description of a job row's current state, for the
 * account page's Jobs card. */
export function describeJob(job: JobSummary | JobStatusResult): string {
  switch (job.status) {
    case "uploading":
      return "Uploading…";
    case "queued":
      return "Queued";
    case "running":
      return job.type === "import"
        ? `Importing… (${plural(job.counts.notes, "note")}, ${plural(job.counts.attachments, "attachment")} so far)`
        : `Exporting… (${plural(job.counts.files, "file")} so far)`;
    case "done":
      if (job.type === "export") return `${plural(job.counts.files, "file")} exported`;
      return (
        `${plural(job.counts.notes, "note")}, ${plural(job.counts.attachments, "attachment")}` +
        (job.counts.skipped > 0 ? `, ${plural(job.counts.skipped, "skipped")}` : "") +
        (job.textOnly ? " (text only)" : "")
      );
    case "failed":
      return job.error ? `Failed: ${job.error}` : "Failed";
  }
}
