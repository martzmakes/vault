#!/usr/bin/env node
// Mints a short-lived bearer token for a Vault deployment, signed with
// the same HS256 secret the OAuth Lambda uses, read live from SSM.
//
// Usage:
//   npm run mint -- --email owner@example.com
//   npm run mint -- --email owner@example.com --ttl 300
//   npm run mint -- --tenant <id> --email someone@example.com   (override the id from TENANTS)
//   npm run mint -- --email owner@example.com --client <id>  (defaults to "scripts/mint-token")
//
// Prints the raw token to stdout (and nothing else), so it can be captured
// directly: TOKEN=$(npm run -s mint -- --email owner@example.com)

import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { SignJWT } from "jose";
import { tenantIdForEmail } from "../lib/tenants.js";

const PUBLIC_HOST = process.env.PUBLIC_HOST;
if (!PUBLIC_HOST) throw new Error("PUBLIC_HOST is not set. Copy .env.example to .env and fill it in (see docs/deploy.md).");
const ISSUER = `https://${PUBLIC_HOST}`;
const AUDIENCE = `https://${PUBLIC_HOST}/mcp`;
const SECRET_PARAM_NAME = "/obsidian-mcp/jwt-secret";
const DEFAULT_TTL_SECONDS = 3600;

interface Args {
  tenant: string;
  email: string;
  ttl: number;
  client: string;
}

function parseArgs(argv: string[]): Args {
  let tenant: string | undefined;
  let email: string | undefined;
  let ttl = DEFAULT_TTL_SECONDS;
  let client = "scripts/mint-token";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tenant") tenant = argv[++i];
    else if (arg === "--email") email = argv[++i];
    else if (arg === "--ttl") ttl = Number(argv[++i]);
    else if (arg === "--client") client = argv[++i];
  }

  if (!email) throw new Error("Missing required flag: --email <email>");
  if (!tenant) tenant = tenantIdForEmail(email) ?? undefined;
  if (!tenant) throw new Error(`${email} is not in TENANTS; pass --tenant <tenantId> to override`);
  if (!Number.isFinite(ttl) || ttl <= 0) throw new Error("--ttl must be a positive number of seconds");

  return { tenant, email, ttl, client };
}

async function getSigningSecret(): Promise<Uint8Array> {
  const region = process.env.AWS_REGION ?? "us-east-1";
  const ssm = new SSMClient({ region });
  const res = await ssm.send(
    new GetParameterCommand({ Name: SECRET_PARAM_NAME, WithDecryption: true }),
  );
  const value = res.Parameter?.Value;
  if (!value) {
    throw new Error(
      `SSM parameter ${SECRET_PARAM_NAME} has no value. Run scripts/bootstrap-secret.sh first.`,
    );
  }
  return new TextEncoder().encode(value);
}

async function main() {
  const { tenant, email, ttl, client } = parseArgs(process.argv.slice(2));
  const secret = await getSigningSecret();

  const token = await new SignJWT({
    tenant_id: tenant,
    scope: "mcp:read mcp:tools",
    client_id: client,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(email)
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttl)
    .sign(secret);

  process.stdout.write(token + "\n");
}

main().catch((err) => {
  console.error(`mint-token failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
