#!/usr/bin/env node
// Tenant registry admin. Reads/writes the META row in the TenantsTable.
//
// Usage:
//   npm run tenants -- show --email owner@example.com
//   npm run tenants -- show --tenant <uuid>
//   npm run tenants -- set --email owner@example.com --plan pro --unmetered
//   npm run tenants -- set --tenant <uuid> --plan personal --metered --override monthlyAgentOperations=50000
//
// Without --table, the table name is read from the ObsidianMcpStack output
// TenantsTableName. A tenant in TENANTS with no row already behaves as
// pro + unmetered (founder default); `set` makes that explicit and durable.
import { isPlanId, type EntitlementOverrides } from "../lib/plans.js";
import { tenantIdForEmail } from "../lib/tenants.js";
import { TenantsStore } from "../src/aws/tenants-store.js";
import { stackOutputs } from "./stack-outputs.js";

const STACK_NAME = "ObsidianMcpStack";

interface Args {
  command: "show" | "set";
  tenant: string;
  email: string | null;
  plan: string | null;
  unmetered: boolean | null;
  overrides: EntitlementOverrides;
  table: string | null;
}

function parseArgs(argv: string[]): Args {
  const command = argv[0];
  if (command !== "show" && command !== "set") throw new Error("usage: tenants <show|set> [--email e | --tenant id] [--plan p] [--unmetered|--metered] [--override k=v]...");
  let tenant: string | undefined;
  let email: string | null = null;
  let plan: string | null = null;
  let unmetered: boolean | null = null;
  let table: string | null = null;
  const overrides: Record<string, number> = {};
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--tenant") tenant = argv[++i];
    else if (arg === "--email") email = argv[++i];
    else if (arg === "--plan") plan = argv[++i];
    else if (arg === "--unmetered") unmetered = true;
    else if (arg === "--metered") unmetered = false;
    else if (arg === "--table") table = argv[++i];
    else if (arg === "--override") {
      const [k, v] = (argv[++i] ?? "").split("=");
      if (!k || v === undefined || !Number.isFinite(Number(v))) throw new Error(`--override expects key=number, got ${argv[i]}`);
      overrides[k] = Number(v);
    }
  }
  if (!tenant && email) tenant = tenantIdForEmail(email) ?? undefined;
  if (!tenant) throw new Error("need --tenant <id> or --email <allow-listed email>");
  if (plan !== null && !isPlanId(plan)) throw new Error(`--plan must be free, personal or pro (got ${plan})`);
  return { command, tenant, email, plan, unmetered, overrides: overrides as EntitlementOverrides, table };
}

async function tableName(explicit: string | null): Promise<string> {
  if (explicit) return explicit;
  const out = (await stackOutputs(STACK_NAME)).TenantsTableName;
  if (!out) throw new Error(`stack output TenantsTableName not found on ${STACK_NAME}`);
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const store = new TenantsStore(await tableName(args.table));
  const existing = await store.getTenant(args.tenant);

  if (args.command === "show") {
    const vaults = await store.listVaults(args.tenant);
    console.log(
      JSON.stringify(
        {
          tenant: existing ?? { tenantId: args.tenant, row: null, note: "no META row; founder tenants default to pro+unmetered, others to free" },
          vaults,
        },
        null,
        2,
      ),
    );
    return;
  }

  const now = new Date().toISOString();
  const record = {
    tenantId: args.tenant,
    plan: isPlanId(args.plan) ? args.plan : existing?.plan ?? "free",
    unmetered: args.unmetered ?? existing?.unmetered ?? false,
    overrides: { ...(existing?.overrides ?? {}), ...args.overrides },
    email: args.email ?? existing?.email ?? null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    defaultVaultId: existing?.defaultVaultId ?? null,
  };
  await store.putTenant(record);
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
