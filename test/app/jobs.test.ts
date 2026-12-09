// Unit tests for app/web/jobs.ts's pure helpers (no DOM, no XHR):
// describeJob's per-status strings and pollJob's settle/cap behaviour.
// uploadWithProgress needs a real XMLHttpRequest/File and is exercised only
// by the Playwright suite (test/app/web.e2e.test.ts).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachmentUploadPath, describeJob, pollJob } from "../../app/web/jobs.js";
import type { JobStatusResult, JobSummary } from "../../app/shared/types.js";

function job(overrides: Partial<JobSummary> = {}): JobSummary {
  return {
    jobId: "20261003T140000Z-0000aaaa",
    type: "import",
    vaultId: "vault-1",
    status: "queued",
    createdAt: "2026-10-03T14:00:00.000Z",
    updatedAt: "2026-10-03T14:00:00.000Z",
    key: "tenants/t/vaults/vault-1/imports/20261003T140000Z-0000aaaa.zip",
    counts: { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 },
    ...overrides,
  };
}

describe("describeJob", () => {
  it("describes an uploading job", () => {
    expect(describeJob(job({ status: "uploading" }))).toBe("Uploading…");
  });

  it("describes a queued job", () => {
    expect(describeJob(job({ status: "queued" }))).toBe("Queued");
  });

  it("describes a running import with counts so far", () => {
    expect(
      describeJob(job({ status: "running", counts: { files: 3, notes: 2, attachments: 1, skipped: 0, bytes: 100 } })),
    ).toBe("Importing… (2 notes, 1 attachment so far)");
  });

  it("describes a running export with counts so far", () => {
    expect(
      describeJob(job({ type: "export", status: "running", counts: { files: 5, notes: 0, attachments: 0, skipped: 0, bytes: 100 } })),
    ).toBe("Exporting… (5 files so far)");
  });

  it("describes a done import, including skipped and text-only", () => {
    expect(
      describeJob(
        job({ status: "done", counts: { files: 3, notes: 2, attachments: 1, skipped: 1, bytes: 100 } }),
      ),
    ).toBe("2 notes, 1 attachment, 1 skipped");
    expect(
      describeJob(
        job({ status: "done", counts: { files: 2, notes: 2, attachments: 0, skipped: 1, bytes: 100 }, textOnly: true }),
      ),
    ).toBe("2 notes, 0 attachments, 1 skipped (text only)");
  });

  it("describes a done export", () => {
    expect(
      describeJob(job({ type: "export", status: "done", counts: { files: 4, notes: 3, attachments: 1, skipped: 0, bytes: 100 } })),
    ).toBe("4 files exported");
  });

  it("describes a failed job with and without an error message", () => {
    expect(describeJob(job({ status: "failed", error: "upload not found" }))).toBe("Failed: upload not found");
    expect(describeJob(job({ status: "failed" }))).toBe("Failed");
  });
});

describe("pollJob", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function statusResult(overrides: Partial<JobStatusResult> = {}): JobStatusResult {
    return { ...job(overrides), ...overrides };
  }

  it("resolves immediately when already settled, without waiting", async () => {
    const fetchStatus = vi.fn().mockResolvedValue(statusResult({ status: "done" }));
    const result = await pollJob(fetchStatus, "jobid", 3000, (j) => j.status === "done" || j.status === "failed");
    expect(result.status).toBe("done");
    expect(fetchStatus).toHaveBeenCalledTimes(1);
  });

  it("polls at the given interval until the job settles", async () => {
    const statuses: JobStatusResult[] = [
      statusResult({ status: "queued" }),
      statusResult({ status: "running" }),
      statusResult({ status: "done" }),
    ];
    const fetchStatus = vi.fn(() => Promise.resolve(statuses.shift()!));
    const promise = pollJob(fetchStatus, "jobid", 3000, (j) => j.status === "done" || j.status === "failed");

    await vi.advanceTimersByTimeAsync(3000);
    await vi.advanceTimersByTimeAsync(3000);
    const result = await promise;

    expect(result.status).toBe("done");
    expect(fetchStatus).toHaveBeenCalledTimes(3);
  });

  it("caps at 600 polls and returns whatever the last poll saw", async () => {
    const fetchStatus = vi.fn().mockResolvedValue(statusResult({ status: "queued" }));
    const promise = pollJob(fetchStatus, "jobid", 0, () => false);

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result.status).toBe("queued");
    expect(fetchStatus).toHaveBeenCalledTimes(600);
  });
});

describe("attachmentUploadPath (upload folder prompt)", () => {
  it("joins a folder and the file name, or uses the root for an empty answer", () => {
    expect(attachmentUploadPath("Trips", "photo.png")).toBe("Trips/photo.png");
    expect(attachmentUploadPath("", "photo.png")).toBe("photo.png");
    expect(attachmentUploadPath("   ", "photo.png")).toBe("photo.png");
  });

  it("drops whitespace and leading/trailing slashes instead of producing '//' or an absolute path", () => {
    expect(attachmentUploadPath("Trips/", "photo.png")).toBe("Trips/photo.png");
    expect(attachmentUploadPath(" /Trips/Rome/ ", "photo.png")).toBe("Trips/Rome/photo.png");
    expect(attachmentUploadPath("/", "photo.png")).toBe("photo.png");
  });
});
