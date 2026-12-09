// Which sign-in emails map to which tenant. Read from the TENANTS environment
// variable ("email=tenant-id,email=tenant-id"; see .env.example), so no
// deployment's addresses live in the repository.
//
// Shared by the CDK stack (to provision per-tenant resources) and the Lambdas
// (to stamp and check the tenant_id claim). The stack inlines the value into
// each Lambda bundle at synth time (`commonBundling.define` in lib/stack.ts),
// so the functions see exactly the tenants the stack was built for.
//
// Tenant ids are opaque UUIDs (generate with `uuidgen | tr A-Z a-z`), never
// derived from the email: they name S3 prefixes, the per-tenant S3 Vectors
// index (`t-<id>`) and the IAM session tag, so they must not collide or be
// guessable from a name. Changing an id orphans that tenant's data.

/** Parses "email=id,email=id" (whitespace and empty entries ignored; emails lower-cased). Throws on a malformed entry. */
export function parseTenants(raw: string): Record<string, string> {
  const tenants: Record<string, string> = {};
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const at = trimmed.lastIndexOf("=");
    const email = at === -1 ? "" : trimmed.slice(0, at).trim().toLowerCase();
    const id = at === -1 ? "" : trimmed.slice(at + 1).trim();
    if (!email.includes("@") || !/^[a-z0-9][a-z0-9-]{2,62}$/.test(id)) {
      throw new Error(`TENANTS entry "${trimmed}" is not email=tenant-id`);
    }
    tenants[email] = id;
  }
  return tenants;
}

export const TENANTS: Record<string, string> = parseTenants(process.env.TENANTS ?? "");

export function tenantIdForEmail(email: string): string | null {
  const key = email.trim().toLowerCase();
  return TENANTS[key] ?? null;
}

export const TENANT_IDS: string[] = Array.from(new Set(Object.values(TENANTS)));
