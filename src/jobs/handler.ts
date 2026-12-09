// Jobs Lambda handler (import/export background jobs). Consumes
// `JobsQueue` messages `{ tenantId, vaultId, jobId, type }` (enqueued by the
// MCP Lambda's import_commit/export_begin tools), loads the
// `JOB#<jobId>` row, resolves the tenant's entitlements, and runs
// `importZip` or `exportVault` (./import.js, ./export.js) against a
// VaultStore-backed sink/source. See
// docs/specs/2026-10-03-m3b-import-export-design.md sections
// 1, 4, 5.
import { createWriteStream } from "node:fs";
import { unlink } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Context, SQSBatchResponse, SQSEvent, SQSHandler, SQSRecord } from "aws-lambda";
import { resolveEntitlements } from "../../lib/plans.js";
import { TenantsStore } from "../aws/tenants-store.js";
import { VaultStore } from "../aws/vault-store.js";
import type { JobCounts, JobMessage, JobRecord } from "../core/types.js";
import { defaultTenantRecord } from "../mcp/entitlements.js";
import type { TenantRecord, VaultStoreLike } from "../mcp/deps.js";
import { exportVault, type ExportSource } from "./export.js";
import { importZip, type ImportSink } from "./import.js";

/** The subset of TenantsStore the jobs handler needs, named explicitly so
 * tests can inject an in-memory fake (test/mcp/fakes.ts's FakeTenantStore)
 * without implementing the whole store. */
export interface JobsTenantsStore {
  getTenant(tenantId: string): Promise<TenantRecord | null>;
  getJob(tenantId: string, jobId: string): Promise<JobRecord | null>;
  updateJob(
    tenantId: string,
    jobId: string,
    patch: Partial<Pick<JobRecord, "status" | "counts" | "error" | "textOnly" | "filename">>,
  ): Promise<void>;
}

export interface JobsDeps {
  tenants: JobsTenantsStore;
  vaultFor(tenantId: string, vaultId: string): VaultStoreLike;
  tmpDir?: string;
  log?: (line: string) => void;
}

/** Builds the real, AWS-backed deps. `VaultStore` instances are built per
 * call (cheap: no I/O in its constructor) rather than cached, mirroring the
 * indexer's `defaultDeps(tenantId, vaultId)` -- this handler's single
 * `TenantsStore`, unlike the per-tenant vault store, has no tenant-scoped
 * state so it is safe to build once per container. */
export function defaultDeps(): JobsDeps {
  return {
    tenants: new TenantsStore(),
    vaultFor: (tenantId, vaultId) => new VaultStore(tenantId, vaultId),
    tmpDir: "/tmp",
  };
}

/** How long before the invocation's deadline a still-running job is marked failed. */
const DEADLINE_MARGIN_MS = 30_000;

async function bestEffort(label: string, log: (line: string) => void, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    log(`jobs: ${label} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runImport(
  tenantId: string,
  jobId: string,
  vault: VaultStoreLike,
  tmpPath: string,
  rules: { textOnly: boolean; maxFileSizeBytes: number },
  tenants: JobsTenantsStore,
): Promise<void> {
  const zipName = `${jobId}.zip`;
  const got = await vault.getObjectStream("imports", zipName);
  if (!got) throw new Error("upload not found");

  await pipeline(got.body, createWriteStream(tmpPath));

  const sink: ImportSink = {
    putObject: (kind, path, body, contentType, metadata) => vault.putObject(kind, path, body, contentType, metadata),
  };
  // Counts only: the row is already `running`, and re-asserting the status
  // here would undo a timeout's `failed` mark (see runJob's deadline).
  const onProgress = async (counts: JobCounts): Promise<void> => {
    await tenants.updateJob(tenantId, jobId, { counts });
  };

  const result = await importZip(tmpPath, sink, rules, onProgress);
  await tenants.updateJob(tenantId, jobId, { status: "done", counts: result.counts, textOnly: result.textOnly });
}

async function runExport(tenantId: string, jobId: string, vault: VaultStoreLike, tenants: JobsTenantsStore): Promise<void> {
  const pass = new PassThrough();
  const source: ExportSource = {
    listObjects: () => vault.listObjects(),
    getObjectStream: async (kind, objPath) => {
      const got = await vault.getObjectStream(kind, objPath);
      return got ? { body: got.body, metadata: got.metadata } : null;
    },
  };
  const onProgress = async (counts: JobCounts): Promise<void> => {
    await tenants.updateJob(tenantId, jobId, { counts });
  };

  const upload = vault.putObject("exports", `${jobId}.zip`, pass, "application/zip", undefined, { tagging: "ephemeral=true" });
  // Watch the upload from the start. When S3 refuses it (AccessDenied, a
  // failed part) it rejects without draining the rest of `pass`, so the
  // archive would stall on backpressure for the rest of the invocation, and
  // the rejection itself would go unhandled (crashing the runtime before the
  // row is marked failed). Destroying `pass` with the upload's error makes
  // exportVault reject with it instead.
  const uploadError: Promise<Error | null> = upload.then(
    () => null,
    (err: unknown) => {
      const error = err instanceof Error ? err : new Error(String(err));
      pass.destroy(error);
      return error;
    },
  );

  let counts: JobCounts;
  try {
    counts = await exportVault(source, pass, onProgress);
  } catch (err) {
    // exportVault failed (listing the vault, reading an object, or the zip
    // itself) without ever finishing -- and so without ever ending `pass`,
    // the body stream the multipart upload above is reading from. Left
    // alone, `upload` would simply hang forever waiting for more data that
    // never comes, and any parts already uploaded to S3 would sit there as
    // a genuinely incomplete multipart upload indefinitely: the
    // `ephemeral=true` lifecycle tag only ever lands on a *completed*
    // object, never on an in-progress upload's parts. Destroying `pass`
    // with the same error lets lib-storage's Upload see the failure and
    // abort the multipart upload itself, so `upload` settles instead of
    // dangling.
    pass.destroy(err instanceof Error ? err : new Error(String(err)));
    await uploadError;
    throw err;
  }

  const failedUpload = await uploadError;
  if (failedUpload) throw failedUpload;
  await tenants.updateJob(tenantId, jobId, { status: "done", counts });
}

/**
 * Runs one import or export job to completion. A redelivered message is
 * made harmless rather than racing a second run or erroring: a missing row
 * (something else already removed it) is logged and ignored, and a row
 * already `done` or `failed` (a previous delivery already finished it) is
 * left untouched.
 *
 * On any other failure the row is marked `failed` with the error (best
 * effort -- a slow/unreachable table must not mask the real error), an
 * import's uploaded zip is tagged `ephemeral=true` and its temp file
 * removed (both best effort, logged), and the error is rethrown exactly
 * once so `createHandler` reports the record in `batchItemFailures` and SQS
 * retries (a second failure dead-letters per the queue's
 * `maxReceiveCount: 2`).
 */
export async function runJob(message: JobMessage, deps: JobsDeps, opts: { deadlineAt?: number } = {}): Promise<void> {
  const { tenantId, vaultId, jobId, type } = message;
  const log = deps.log ?? ((line: string) => console.log(line));
  const tmpDir = deps.tmpDir ?? "/tmp";
  const tmpPath = `${tmpDir}/${jobId}.zip`;

  const row = await deps.tenants.getJob(tenantId, jobId);
  if (!row) {
    log(`jobs: job ${tenantId}/${jobId} not found; skipping`);
    return;
  }
  if (row.status === "done" || row.status === "failed") {
    log(`jobs: job ${tenantId}/${jobId} is already ${row.status}; skipping redelivery`);
    return;
  }

  const vault = deps.vaultFor(tenantId, vaultId);

  // A Lambda timeout (or a hang) kills the invocation without ever reaching
  // the catch below, which would leave the row `running` through both SQS
  // deliveries and the DLQ. Shortly before the deadline, mark it failed; a
  // job that still finishes in time overwrites this with `done`, and the
  // redelivery of a killed one sees `failed` and skips.
  const deadlineTimer =
    opts.deadlineAt === undefined
      ? null
      : setTimeout(
          () =>
            void bestEffort("mark job timed out", log, () =>
              deps.tenants.updateJob(tenantId, jobId, {
                status: "failed",
                error: "timed out: the job did not finish within the 15-minute limit",
              }),
            ),
          Math.max(0, opts.deadlineAt - Date.now() - DEADLINE_MARGIN_MS),
        );

  try {
    await deps.tenants.updateJob(tenantId, jobId, { status: "running" });

    const tenantRecord = (await deps.tenants.getTenant(tenantId)) ?? defaultTenantRecord(tenantId);
    const entitlements = resolveEntitlements(tenantRecord.plan, tenantRecord.overrides);
    const rules = { textOnly: entitlements.attachmentStorageBytes === 0, maxFileSizeBytes: entitlements.maxFileSizeBytes };

    if (type === "import") {
      await runImport(tenantId, jobId, vault, tmpPath, rules, deps.tenants);
      await bestEffort("tag import zip ephemeral", log, () => vault.tagEphemeral("imports", `${jobId}.zip`));
      await bestEffort("remove temp file", log, () => unlink(tmpPath));
    } else {
      await runExport(tenantId, jobId, vault, deps.tenants);
    }
  } catch (err) {
    const message_ = err instanceof Error ? err.message : String(err);
    await bestEffort("mark job failed", log, () =>
      deps.tenants.updateJob(tenantId, jobId, { status: "failed", error: message_.slice(0, 500) }),
    );
    if (type === "import") {
      await bestEffort("tag import zip ephemeral", log, () => vault.tagEphemeral("imports", `${jobId}.zip`));
      await bestEffort("remove temp file", log, () => unlink(tmpPath));
    }
    throw err;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}

/**
 * Builds an SQSHandler-shaped function from injected deps, mirroring the
 * indexer's createHandler (src/indexer/handler.ts): a thrown error for one
 * record reports that record's messageId in `batchItemFailures` so SQS
 * retries it (the queue's event source uses `batchSize: 1`, so in practice
 * this isolates one job per retry), while other records in the same batch
 * still succeed.
 */
export function createHandler(
  deps: JobsDeps,
): (event: SQSEvent, context?: Pick<Context, "getRemainingTimeInMillis">) => Promise<SQSBatchResponse> {
  return async (event, context): Promise<SQSBatchResponse> => {
    const batchItemFailures: SQSBatchResponse["batchItemFailures"] = [];
    const deadlineAt = context ? Date.now() + context.getRemainingTimeInMillis() : undefined;

    for (const record of event.Records) {
      try {
        await processRecord(record, deps, deadlineAt);
      } catch (err) {
        console.error(`jobs: failed to process record ${record.messageId}`, err);
        batchItemFailures.push({ itemIdentifier: record.messageId });
      }
    }

    return { batchItemFailures };
  };
}

async function processRecord(record: SQSRecord, deps: JobsDeps, deadlineAt: number | undefined): Promise<void> {
  const message = JSON.parse(record.body) as JobMessage;
  await runJob(message, deps, deadlineAt === undefined ? {} : { deadlineAt });
}

export const handler: SQSHandler = createHandler(defaultDeps()) as SQSHandler;
