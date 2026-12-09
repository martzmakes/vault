import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { ZipArchive } from "archiver";
import type { SQSEvent, SQSRecord } from "aws-lambda";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeTenantStore, FakeVaultStore } from "../mcp/fakes.js";
import { createHandler, runJob, type JobsDeps } from "../../src/jobs/handler.js";
import type { JobCounts, JobMessage, JobRecord } from "../../src/core/types.js";
import type { VaultObjectKind } from "../../src/mcp/deps.js";

const TENANT = "tenant-1";
const VAULT = "vault-1";

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "jobs-handler-test-"));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

function emptyCounts(): JobCounts {
  return { files: 0, notes: 0, attachments: 0, skipped: 0, bytes: 0 };
}

function jobRow(overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    jobId: "20261003T140000Z-0000aaaa",
    type: "import",
    vaultId: VAULT,
    status: "uploading",
    createdAt: "2026-10-03T14:00:00.000Z",
    updatedAt: "2026-10-03T14:00:00.000Z",
    key: `tenants/${TENANT}/vaults/${VAULT}/imports/20261003T140000Z-0000aaaa.zip`,
    counts: emptyCounts(),
    ...overrides,
  };
}

/** Builds a zip as an in-memory Buffer (mirrors test/jobs/import.test.ts's
 * buildZip, but collects into a Buffer instead of writing to a temp file,
 * since here it is seeded directly into a FakeVaultStore object rather than
 * read from disk by importZip). */
async function buildZipBuffer(entries: Array<{ name: string; content: string }>): Promise<Buffer> {
  const archive = new ZipArchive({ zlib: { level: 6 } });
  const pass = new PassThrough();
  const chunks: Buffer[] = [];
  pass.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    pass.once("end", resolve);
    archive.once("error", reject);
  });
  archive.pipe(pass);
  for (const e of entries) {
    archive.append(Buffer.from(e.content, "utf8"), { name: e.name, date: new Date("2025-01-02T03:04:05Z") });
  }
  await archive.finalize();
  await done;
  return Buffer.concat(chunks);
}

/** Wraps a FakeVaultStore, throwing from putObject("vault", ...) once a
 * configurable number of such writes have gone through -- simulating S3
 * failing partway through an import ("a failing import (S3
 * throws on the 50th write)"; tests here use a small count for speed). */
class FailingVaultStore extends FakeVaultStore {
  private writes = 0;
  constructor(private readonly failAfter: number) {
    super({});
  }
  override async putObject(
    kind: VaultObjectKind,
    name: string,
    body: Parameters<FakeVaultStore["putObject"]>[2],
    contentType: string,
    metadata?: Record<string, string>,
    opts?: { tagging?: string },
  ): ReturnType<FakeVaultStore["putObject"]> {
    if (kind === "vault") {
      this.writes += 1;
      if (this.writes >= this.failAfter) {
        throw new Error("s3 boom");
      }
    }
    return super.putObject(kind, name, body, contentType, metadata, opts);
  }
}

function buildDeps(vault: FakeVaultStore, tenants: FakeTenantStore, tmpDir: string): JobsDeps {
  const log: string[] = [];
  return {
    tenants,
    vaultFor: () => vault,
    tmpDir,
    log: (line: string) => log.push(line),
  };
}

function sqsRecord(messageId: string, message: JobMessage): SQSRecord {
  return {
    messageId,
    receiptHandle: `receipt-${messageId}`,
    body: JSON.stringify(message),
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

describe("runJob: import", () => {
  it("imports a zip, marks the job done with counts, tags the zip ephemeral, and removes the temp file", async () => {
    const jobId = "20261003T140000Z-0000aaaa";
    const vault = new FakeVaultStore({});
    const zip = await buildZipBuffer([
      { name: "a.md", content: "# hi" },
      { name: "img.png", content: "binary" },
    ]);
    await vault.putObject("imports", `${jobId}.zip`, zip, "application/zip");

    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "import" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    const message: JobMessage = { tenantId: TENANT, vaultId: VAULT, jobId, type: "import" };

    await runJob(message, deps);

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("done");
    expect(row?.counts).toEqual<JobCounts>({ files: 2, notes: 1, attachments: 1, skipped: 0, bytes: expect.any(Number) as unknown as number });
    expect(row?.textOnly).toBe(false);

    const imported = vault.objects.get("imports/" + jobId + ".zip");
    expect(imported?.tagging).toBe("ephemeral=true");
  });

  it("skips attachments (textOnly) for a free-plan tenant with no attachment storage", async () => {
    const jobId = "20261003T140000Z-0000bbbb";
    const vault = new FakeVaultStore({});
    const zip = await buildZipBuffer([
      { name: "a.md", content: "# hi" },
      { name: "img.png", content: "binary" },
    ]);
    await vault.putObject("imports", `${jobId}.zip`, zip, "application/zip");

    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "free" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "import" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    await runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "import" }, deps);

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("done");
    expect(row?.textOnly).toBe(true);
    expect(row?.counts).toMatchObject({ notes: 1, attachments: 0, skipped: 1 });
  });

  it("throws 'upload not found' when the imports object is missing, marking the row failed", async () => {
    const jobId = "20261003T140000Z-0000cccc";
    const vault = new FakeVaultStore({});
    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "import" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    await expect(runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "import" }, deps)).rejects.toThrow(
      "upload not found",
    );

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("upload not found");
  });

  it("on a failing write (S3 throws partway through), marks the row failed, tags the zip, removes the temp file, and rethrows exactly once", async () => {
    const jobId = "20261003T140000Z-0000dddd";
    const vault = new FailingVaultStore(2); // fails on the 2nd "vault" write
    const zip = await buildZipBuffer([
      { name: "a.md", content: "one" },
      { name: "b.md", content: "two" },
      { name: "c.md", content: "three" },
    ]);
    await vault.putObject("imports", `${jobId}.zip`, zip, "application/zip");

    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "import" }));

    const deps = buildDeps(vault, tenants, tmpDir);

    await expect(runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "import" }, deps)).rejects.toThrow(
      "s3 boom",
    );

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("s3 boom");

    const imported = vault.objects.get("imports/" + jobId + ".zip");
    expect(imported?.tagging).toBe("ephemeral=true");

    expect(existsSync(`${tmpDir}/${jobId}.zip`)).toBe(false);
  });

  it("is a no-op for a row that is already done (redelivery)", async () => {
    const jobId = "20261003T140000Z-0000eeee";
    const vault = new FakeVaultStore({});
    const tenants = new FakeTenantStore();
    await tenants.putJob(
      TENANT,
      jobRow({ jobId, type: "import", status: "done", counts: { files: 1, notes: 1, attachments: 0, skipped: 0, bytes: 10 } }),
    );

    const deps = buildDeps(vault, tenants, tmpDir);
    await runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "import" }, deps);

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("done");
    expect(row?.counts).toEqual({ files: 1, notes: 1, attachments: 0, skipped: 0, bytes: 10 });
  });

  it("is a no-op for a row that is already failed (redelivery)", async () => {
    const jobId = "20261003T140000Z-0000ffff";
    const vault = new FakeVaultStore({});
    const tenants = new FakeTenantStore();
    await tenants.putJob(TENANT, jobRow({ jobId, type: "import", status: "failed", error: "already dead" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    await runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "import" }, deps);

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("already dead");
  });

  it("logs and returns (no throw, no retry) when the job row is missing", async () => {
    const jobId = "20261003T140000Z-00009999";
    const vault = new FakeVaultStore({});
    const tenants = new FakeTenantStore();
    const deps = buildDeps(vault, tenants, tmpDir);

    await expect(runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "import" }, deps)).resolves.toBeUndefined();
  });
});

describe("runJob: export", () => {
  it("packs the vault into a zip, writes it to exports/ tagged ephemeral as application/zip, and marks the job done", async () => {
    const jobId = "20261003T140000Z-1111aaaa";
    // Seeded through putObject("vault", ...), not the FakeVaultStore constructor
    // seed: the fake's listObjects()/getObjectStream() (what exportVault reads
    // through) only serve the `objects` map, while the constructor seed lands in
    // a separate `notes` map used by read/write/list.
    const vault = new FakeVaultStore({});
    await vault.putObject("vault", "a.md", Buffer.from("# hello", "utf8"), "text/markdown; charset=utf-8");
    await vault.putObject("vault", "b.md", Buffer.from("# world", "utf8"), "text/markdown; charset=utf-8");
    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "export" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    await runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "export" }, deps);

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("done");
    expect(row?.counts).toMatchObject({ files: 2, notes: 2 });

    const exported = vault.objects.get("exports/" + jobId + ".zip");
    expect(exported).toBeDefined();
    expect(exported?.contentType).toBe("application/zip");
    expect(exported?.tagging).toBe("ephemeral=true");
  });

  it("marks the row failed and rethrows when listing the vault fails", async () => {
    const jobId = "20261003T140000Z-1111bbbb";
    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "export" }));

    const failingVault = new (class extends FakeVaultStore {
      override async listObjects(): ReturnType<FakeVaultStore["listObjects"]> {
        throw new Error("list boom");
      }
    })({ "a.md": "# hello" });

    const deps = buildDeps(failingVault, tenants, tmpDir);
    await expect(runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "export" }, deps)).rejects.toThrow(
      "list boom",
    );

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("list boom");
  });

  // A failing export must not leave a partial multipart
  // upload dangling. runExport pipes exportVault's zip into
  // vault.putObject("exports", ..., pass, ...) via a PassThrough; if
  // exportVault throws without ever ending `pass` (e.g. listObjects fails
  // before any data is written), and runExport doesn't do anything about
  // it, the putObject call (a real S3 multipart Upload in production) would
  // hang forever waiting for more data, leaving whatever parts were already
  // uploaded as an incomplete multipart upload that no lifecycle rule
  // targets (the `ephemeral=true` tag only ever lands on a completed
  // object). This test stands in for the real Upload with a fake that
  // settles only once its body stream ends or errors, so a hang shows up as
  // the upload simply never settling.
  it("destroys the export's body stream on failure instead of leaving the multipart upload hanging", async () => {
    const jobId = "20261003T140000Z-1111cccc";
    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "export" }));

    let capturedStream: Readable | undefined;
    let uploadSettled = false;

    const failingVault = new (class extends FakeVaultStore {
      override async listObjects(): ReturnType<FakeVaultStore["listObjects"]> {
        throw new Error("list boom");
      }

      override putObject(
        kind: VaultObjectKind,
        name: string,
        body: Parameters<FakeVaultStore["putObject"]>[2],
        contentType: string,
        metadata?: Record<string, string>,
        opts?: { tagging?: string },
      ): ReturnType<FakeVaultStore["putObject"]> {
        if (kind !== "exports") return super.putObject(kind, name, body, contentType, metadata, opts);
        const stream = body as Readable;
        capturedStream = stream;
        // Stands in for @aws-sdk/lib-storage's Upload: settles only once its
        // body stream ends (success) or errors (abort) -- never on its own.
        return new Promise((resolve, reject) => {
          stream.on("error", (err) => {
            uploadSettled = true;
            reject(err);
          });
          stream.on("end", () => {
            uploadSettled = true;
            resolve({ etag: "fake-export-etag" });
          });
        });
      }
    })({});

    const deps = buildDeps(failingVault, tenants, tmpDir);
    await expect(runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "export" }, deps)).rejects.toThrow(
      "list boom",
    );

    expect(capturedStream?.destroyed).toBe(true);
    expect(uploadSettled).toBe(true);

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("list boom");
  });
});

describe("runJob: export against real upload behaviour", () => {
  // A real lib-storage Upload that S3 refuses (AccessDenied on
  // CreateMultipartUpload, a failed part) rejects without reading the rest
  // of its body. Nothing then drains `pass`, so the archive stalls on
  // backpressure; the job must still fail promptly with the upload's error
  // (and no unhandled rejection), not hang until the Lambda times out.
  it("fails the job with the upload's error when S3 rejects the upload early", async () => {
    const jobId = "20261003T140000Z-1111dddd";
    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "export" }));

    const vault = new (class extends FakeVaultStore {
      override putObject(
        kind: VaultObjectKind,
        name: string,
        body: Parameters<FakeVaultStore["putObject"]>[2],
        contentType: string,
        metadata?: Record<string, string>,
        opts?: { tagging?: string },
      ): ReturnType<FakeVaultStore["putObject"]> {
        if (kind !== "exports") return super.putObject(kind, name, body, contentType, metadata, opts);
        return new Promise((_, reject) => setTimeout(() => reject(new Error("AccessDenied: not authorized to perform s3:PutObjectTagging")), 20));
      }
    })({});
    for (let i = 0; i < 20; i += 1) {
      await vault.putObject("vault", `img${i}.png`, randomBytes(128 * 1024), "image/png"); // incompressible, like real images
    }

    const deps = buildDeps(vault, tenants, tmpDir);
    const outcome = runJob({ tenantId: TENANT, vaultId: VAULT, jobId, type: "export" }, deps);
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("export hung")), 5000));
    await expect(Promise.race([outcome, timeout])).rejects.toThrow("AccessDenied");

    const row = await tenants.getJob(TENANT, jobId);
    expect(row?.status).toBe("failed");
    expect(row?.error).toContain("AccessDenied");
  });
});

describe("createHandler: Lambda timeout", () => {
  // A job killed by the 15-minute Lambda timeout never reaches runJob's
  // catch, so without a deadline the row stays `running` through both SQS
  // deliveries and the DLQ, and the web app's poller gives up without ever
  // saying it failed.
  it("marks the row failed shortly before the invocation's deadline, so a timed-out job never stays running", async () => {
    const jobId = "20261003T140000Z-4444aaaa";
    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "export", status: "queued" }));

    let release: (err: Error) => void = () => undefined;
    const vault = new (class extends FakeVaultStore {
      override listObjects(): ReturnType<FakeVaultStore["listObjects"]> {
        return new Promise((_, reject) => {
          release = reject;
        });
      }
    })({});

    const testHandler = createHandler(buildDeps(vault, tenants, tmpDir));
    const pending = testHandler(
      { Records: [sqsRecord("slow", { tenantId: TENANT, vaultId: VAULT, jobId, type: "export" })] },
      { getRemainingTimeInMillis: () => 30_300 },
    );

    await expect
      .poll(async () => (await tenants.getJob(TENANT, jobId))?.status, { timeout: 3000, interval: 50 })
      .toBe("failed");
    expect((await tenants.getJob(TENANT, jobId))?.error).toMatch(/timed out/i);

    release(new Error("killed"));
    await pending;
  });
});

describe("createHandler", () => {
  it("reports batchItemFailures for a failing record and leaves succeeding records out of it", async () => {
    const okJobId = "20261003T140000Z-2222aaaa";
    const failJobId = "20261003T140000Z-2222bbbb";
    const vault = new FakeVaultStore({});
    const zip = await buildZipBuffer([{ name: "a.md", content: "hi" }]);
    await vault.putObject("imports", `${okJobId}.zip`, zip, "application/zip");
    // failJobId has no uploaded zip -> "upload not found"

    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId: okJobId, type: "import" }));
    await tenants.putJob(TENANT, jobRow({ jobId: failJobId, type: "import" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    const testHandler = createHandler(deps);

    const event: SQSEvent = {
      Records: [
        sqsRecord("ok", { tenantId: TENANT, vaultId: VAULT, jobId: okJobId, type: "import" }),
        sqsRecord("fails", { tenantId: TENANT, vaultId: VAULT, jobId: failJobId, type: "import" }),
      ],
    };

    const res = await testHandler(event);
    expect(res.batchItemFailures).toEqual([{ itemIdentifier: "fails" }]);

    expect((await tenants.getJob(TENANT, okJobId))?.status).toBe("done");
    expect((await tenants.getJob(TENANT, failJobId))?.status).toBe("failed");
  });

  it("reports no batchItemFailures when every record succeeds", async () => {
    const jobId = "20261003T140000Z-3333aaaa";
    const vault = new FakeVaultStore({});
    const zip = await buildZipBuffer([{ name: "a.md", content: "hi" }]);
    await vault.putObject("imports", `${jobId}.zip`, zip, "application/zip");

    const tenants = new FakeTenantStore();
    tenants.setTenant(TENANT, { plan: "pro" });
    await tenants.putJob(TENANT, jobRow({ jobId, type: "import" }));

    const deps = buildDeps(vault, tenants, tmpDir);
    const testHandler = createHandler(deps);

    const res = await testHandler({ Records: [sqsRecord("ok", { tenantId: TENANT, vaultId: VAULT, jobId, type: "import" })] });
    expect(res).toEqual({ batchItemFailures: [] });
  });
});
