#!/usr/bin/env node
// Uploads every file under sample-vault/ to
//   s3://{bucket}/tenants/{tenantId}/vaults/{vaultId}/vault/{path}
// using PutObject with a content type derived from the file extension.
//
// Usage:
//   npm run seed -- --vault <id>                       (tenant = first id in TENANTS)
//   npm run seed -- --tenant <id> --vault <id> --bucket my-bucket-name
//
// --vault is required: this script no longer guesses a vault id.
// Without --bucket, the bucket name is read from the ObsidianMcpStack
// CloudFormation output VaultBucketName.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  CloudFormationClient,
  DescribeStacksCommand,
} from "@aws-sdk/client-cloudformation";
import { TENANT_IDS } from "../lib/tenants.js";
import { vaultKey } from "../src/core/paths.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const STACK_NAME = "ObsidianMcpStack";
const DEFAULT_TENANT = TENANT_IDS[0]!;

const CONTENT_TYPES: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".pdf": "application/pdf",
};

function contentTypeFor(path: string): string {
  return CONTENT_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

interface Args {
  tenant: string;
  bucket: string | null;
  vault: string | null;
}

function parseArgs(argv: string[]): Args {
  let tenant = DEFAULT_TENANT;
  let bucket: string | null = null;
  let vault: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tenant") tenant = argv[++i];
    else if (arg === "--bucket") bucket = argv[++i];
    else if (arg === "--vault") vault = argv[++i];
  }
  return { tenant, bucket, vault };
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

async function resolveBucketName(explicit: string | null): Promise<string> {
  if (explicit) return explicit;

  const region = process.env.AWS_REGION ?? "us-east-1";
  const cfn = new CloudFormationClient({ region });
  const res = await cfn.send(new DescribeStacksCommand({ StackName: STACK_NAME }));
  const stack = res.Stacks?.[0];
  const output = stack?.Outputs?.find((o) => o.OutputKey === "VaultBucketName");
  if (!output?.OutputValue) {
    throw new Error(
      `Could not find output VaultBucketName on stack ${STACK_NAME}. Pass --bucket explicitly, or deploy the stack first.`,
    );
  }
  return output.OutputValue;
}

async function main() {
  const { tenant, bucket: explicitBucket, vault } = parseArgs(process.argv.slice(2));
  if (!vault) throw new Error("--vault <id> is required (run `npm run tenants -- show` or `migrate-layout` to find it)");
  const sampleVaultDir = join(__dirname, "..", "sample-vault");

  const bucket = await resolveBucketName(explicitBucket);
  const region = process.env.AWS_REGION ?? "us-east-1";
  const s3 = new S3Client({ region });

  const files = walk(sampleVaultDir);
  const destRoot = vaultKey(tenant, vault, "vault", "");
  console.log(`Uploading ${files.length} files from ${sampleVaultDir} to s3://${bucket}/${destRoot} ...`);

  let uploaded = 0;
  for (const filePath of files) {
    const relPath = relative(sampleVaultDir, filePath).split(sep).join("/");
    const key = vaultKey(tenant, vault, "vault", relPath);
    const body = readFileSync(filePath);
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: body,
        ContentType: contentTypeFor(filePath),
        ContentLength: statSync(filePath).size,
      }),
    );
    uploaded++;
    console.log(`  [${uploaded}/${files.length}] ${key}`);
  }

  console.log(`Done. Uploaded ${uploaded} files to tenant "${tenant}".`);
}

main().catch((err) => {
  console.error(`seed-vault failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
