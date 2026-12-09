#!/usr/bin/env node
// Re-queue every note of a tenant for the indexer, as S3 ObjectCreated
// notifications on the index queue. The indexer reprocesses notes whose
// sidecar predates the current schema (no Bedrock calls: chunk hashes are
// unchanged) and short-circuits the rest, so this is safe to run repeatedly.
//
// Usage:
//   npm run reindex                              (tenant = first id in TENANTS)
//   npm run reindex -- --tenant <id> [--vault <id>] [--prefix Projects/] [--bucket b] [--queue-url u]
//
// --vault defaults to the tenant's defaultVaultId (read from the TenantsTable
// stack output); pass it explicitly to reindex a non-default vault.
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { SendMessageBatchCommand, SQSClient } from "@aws-sdk/client-sqs";
import { TENANT_IDS } from "../lib/tenants.js";
import { vaultKey } from "../src/core/paths.js";
import { TenantsStore } from "../src/aws/tenants-store.js";
import { stackOutputs } from "./stack-outputs.js";

function parseArgs(argv: string[]) {
  let tenant = TENANT_IDS[0]!;
  let prefix = "";
  let bucket: string | null = null;
  let queueUrl: string | null = null;
  let vault: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--tenant") tenant = argv[++i];
    else if (a === "--prefix") prefix = argv[++i];
    else if (a === "--bucket") bucket = argv[++i];
    else if (a === "--queue-url") queueUrl = argv[++i];
    else if (a === "--vault") vault = argv[++i];
  }
  return { tenant, prefix, bucket, queueUrl, vault };
}

/** The per-vault reindex root: `tenants/<t>/vaults/<v>/vault/<prefix>`. */
export function vaultRoot(tenant: string, vault: string, prefix: string): string {
  return vaultKey(tenant, vault, "vault", normalizePrefix(prefix));
}

/** S3 encodes keys in notifications like a query string: spaces become "+". */
function s3EncodeKey(key: string): string {
  return encodeURIComponent(key).replace(/%20/g, "+").replace(/%2F/g, "/");
}

/**
 * A non-empty folder prefix must end in "/", or S3's ListObjectsV2 prefix
 * match (a plain string prefix, not segment-aware) also picks up sibling
 * keys that merely start with the same characters: `--prefix Projects`
 * without this would also match `tenants/<t>/vault/Projects2/Note.md` and
 * `tenants/<t>/vault/ProjectsArchive.md`.
 */
export function normalizePrefix(prefix: string): string {
  return prefix === "" || prefix.endsWith("/") ? prefix : `${prefix}/`;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const needOutputs = !(args.bucket && args.queueUrl) || args.vault === null;
  const out = needOutputs ? await stackOutputs() : {};
  const bucket = args.bucket ?? out.VaultBucketName;
  const queueUrl = args.queueUrl ?? out.IndexQueueUrl;
  if (!bucket || !queueUrl) throw new Error("need VaultBucketName and IndexQueueUrl (stack outputs or flags)");

  let vault = args.vault;
  if (vault === null) {
    const tableName = out.TenantsTableName;
    if (!tableName) throw new Error("stack output TenantsTableName not found; pass --vault explicitly");
    const tenant = await new TenantsStore(tableName).getTenant(args.tenant);
    if (!tenant?.defaultVaultId) throw new Error("tenant has no default vault; pass --vault");
    vault = tenant.defaultVaultId;
  }

  const s3 = new S3Client({});
  const sqs = new SQSClient({});
  const root = vaultRoot(args.tenant, vault, args.prefix);
  let token: string | undefined;
  let sent = 0;
  let batch: string[] = [];
  const flush = async () => {
    if (batch.length === 0) return;
    const res = await sqs.send(
      new SendMessageBatchCommand({
        QueueUrl: queueUrl,
        Entries: batch.map((key, i) => ({
          Id: String(i),
          MessageBody: JSON.stringify({ Records: [{ eventName: "ObjectCreated:Put", s3: { object: { key: s3EncodeKey(key) } } }] }),
        })),
      }),
    );
    if (res.Failed && res.Failed.length > 0) {
      const failedKeys = res.Failed.map((f) => batch[Number(f.Id)] ?? f.Id);
      throw new Error(`SQS rejected ${res.Failed.length} message(s): ${failedKeys.join(", ")} (${res.Failed[0]?.Message ?? "no message"}); re-run to retry`);
    }
    sent += batch.length;
    batch = [];
  };
  do {
    const res = await s3.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: root, ContinuationToken: token }));
    for (const obj of res.Contents ?? []) {
      if (!obj.Key?.endsWith(".md")) continue;
      batch.push(obj.Key);
      if (batch.length === 10) await flush();
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  await flush();
  console.log(`queued ${sent} note(s) under ${root} for re-indexing`);
}

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
