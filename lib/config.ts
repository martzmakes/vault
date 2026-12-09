// Deployment settings, read from the environment at synth time. Copy
// .env.example to .env and fill it in: cdk.json and the npm scripts load .env
// when it exists. The settings that identify a deployment have no default, so
// a synth without them fails instead of building someone else's stack.
// Keep secrets out of here: the JWT secret lives in SSM.
import { siteSettingsFromEnv } from "./site.js";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim().length === 0) {
    throw new Error(`${name} is not set. Copy .env.example to .env and fill it in (see docs/deploy.md).`);
  }
  return value;
}

// The project's original name. It tags every resource and names the SSM
// secret (`/obsidian-mcp/jwt-secret`), so it stays as it is: changing it would
// orphan a live deployment's secret and cost-allocation history.
export const PROJECT_SLUG = "obsidian-mcp";

export const config = {
  /** The host the server answers on, e.g. "vault.example.com". */
  publicHost: required("PUBLIC_HOST"),
  /** The Route 53 hosted zone that host is a record in, e.g. "example.com". */
  parentZoneName: required("PARENT_ZONE_NAME"),
  /** Comma-separated sign-in allow-list. */
  allowedEmails: required("ALLOWED_EMAILS"),
  /** "email=tenant-id,..." (lib/tenants.ts). */
  tenants: required("TENANTS"),
  /** The SES identity magic-link mail is sent from, e.g. "Vault <no-reply@example.com>". */
  sesFromAddress: required("SES_FROM_ADDRESS"),
  embedModelId: process.env.EMBED_MODEL_ID ?? "amazon.titan-embed-text-v2:0",
  embedDimensions: Number(process.env.EMBED_DIMENSIONS ?? "512"),
  jwtSecretName: `/${PROJECT_SLUG}/jwt-secret`,
  // Owner nudge (docs/adr/0013-owner-nudge.md): the name of an SSM
  // SecureString holding the relay settings. Unset (the default) leaves the
  // feature out of the stack entirely.
  nudgeConfigParam: process.env.NUDGE_CONFIG_PARAM || undefined,
  // Optional public contact points and source link (lib/site.ts): unlike the
  // settings above, a deployment works without them, so unset leaves the
  // matching link off the pages instead of failing the synth.
  site: siteSettingsFromEnv(),
  // CDK fills these from the active profile when unset.
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
  // Cost guard: a monthly AWS Budget filtered on the Project tag every stack
  // resource carries.
  budgetAlertEmail: required("BUDGET_ALERT_EMAIL"),
  monthlyBudgetUsd: Number(process.env.MONTHLY_BUDGET_USD ?? "50"),
} as const;
