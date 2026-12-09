// Pure metering decisions (no I/O): given a tenant's entitlements, this
// month's usage and this minute's rate counts, may a tool call proceed, and
// which counters does it consume? The order encodes pricing.md's rules:
// rate limit before quota; exhausted operations still allow one read a
// minute ("trickle"), never a write. Every refusal names the reset time so
// an agent can plan.
import type { Entitlements } from "../../lib/plans.js";
import { TENANT_IDS, TENANTS } from "../../lib/tenants.js";
import type { TenantRecord, UsageCounters } from "./deps.js";

export type MeterKind = "operation" | "semantic_search";
export interface MeterSpec {
  readOnly: boolean;
  kinds: MeterKind[];
}
export interface RateCounts {
  operations: number;
  trickle: number;
}
export interface MeterError {
  code: "QUOTA_EXCEEDED" | "RATE_LIMITED";
  message: string;
  fields: Record<string, unknown>;
}
export type MeterDecision = { allow: true; count: MeterKind[] } | { allow: false; error: MeterError };

/** Tenants in TENANTS with no META row are founders: pro, unmetered (self-serve accounts would replace this). Anyone else without a row is free, metered. */
export function defaultTenantRecord(tenantId: string): TenantRecord {
  const founder = TENANT_IDS.includes(tenantId);
  const email = Object.entries(TENANTS).find(([, id]) => id === tenantId)?.[0] ?? null;
  const now = new Date(0).toISOString();
  return { tenantId, plan: founder ? "pro" : "free", unmetered: founder, overrides: {}, email, createdAt: now, updatedAt: now, defaultVaultId: null };
}

export function firstPartyClientId(publicHost: string): string {
  return `https://${publicHost}/app/oauth-client.json`;
}

export function monthKey(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

export function monthResetsAt(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString();
}

export function minuteWindow(now: Date): string {
  return String(Math.floor(now.getTime() / 60_000));
}

export function secondsToNextMinute(now: Date): number {
  const into = Math.floor((now.getTime() % 60_000) / 1000);
  return 60 - into;
}

function refuse(code: MeterError["code"], message: string, fields: Record<string, unknown>): MeterDecision {
  return { allow: false, error: { code, message, fields } };
}

export function decide(input: {
  entitlements: Entitlements;
  usage: UsageCounters;
  rates: RateCounts;
  spec: MeterSpec;
  now: Date;
}): MeterDecision {
  const { entitlements: e, usage, rates, spec, now } = input;
  const resetsAt = monthResetsAt(now);
  const retryAfterSeconds = secondsToNextMinute(now);

  if (rates.operations > e.operationsPerMinute) {
    return refuse(
      "RATE_LIMITED",
      `rate limit: ${e.operationsPerMinute} operations per minute per client; retry in ${retryAfterSeconds}s`,
      { limit: e.operationsPerMinute, window: "minute", retryAfterSeconds },
    );
  }

  if (
    spec.kinds.includes("semantic_search") &&
    e.monthlySemanticSearches !== null &&
    usage.semanticSearches >= e.monthlySemanticSearches
  ) {
    return refuse(
      "QUOTA_EXCEEDED",
      `monthly semantic searches exhausted (${usage.semanticSearches}/${e.monthlySemanticSearches} on ${e.plan}); resets ${resetsAt}; search_text still works`,
      { quota: "semanticSearches", used: usage.semanticSearches, limit: e.monthlySemanticSearches, resetsAt, plan: e.plan },
    );
  }

  if (spec.kinds.includes("operation") && usage.agentOperations >= e.monthlyAgentOperations) {
    if (spec.readOnly && rates.trickle <= 1) {
      return { allow: true, count: spec.kinds.filter((k) => k !== "operation") };
    }
    const fields = { quota: "agentOperations", used: usage.agentOperations, limit: e.monthlyAgentOperations, resetsAt, plan: e.plan };
    return spec.readOnly
      ? refuse(
          "QUOTA_EXCEEDED",
          `monthly agent operations exhausted (${usage.agentOperations}/${e.monthlyAgentOperations} on ${e.plan}); reads continue at one per minute; resets ${resetsAt}`,
          fields,
        )
      : refuse(
          "QUOTA_EXCEEDED",
          `monthly agent operations exhausted (${usage.agentOperations}/${e.monthlyAgentOperations} on ${e.plan}); writes resume ${resetsAt} or after an upgrade`,
          fields,
        );
  }

  return { allow: true, count: spec.kinds };
}
