import { describe, expect, it } from "vitest";
import { PLANS, resolveEntitlements } from "../../lib/plans.js";
import {
  decide,
  firstPartyClientId,
  minuteWindow,
  monthKey,
  monthResetsAt,
  secondsToNextMinute,
} from "../../src/mcp/entitlements.js";

const NOW = new Date("2026-10-31T23:59:30.000Z");
const zero = { agentOperations: 0, semanticSearches: 0, egressBytes: 0 };
const calm = { operations: 1, trickle: 0 };
const read = { readOnly: true, kinds: ["operation" as const] };
const write = { readOnly: false, kinds: ["operation" as const] };
const semantic = { readOnly: true, kinds: ["operation" as const, "semantic_search" as const] };

describe("time helpers (UTC)", () => {
  it("keys the month in UTC and resets at the next month's first instant", () => {
    expect(monthKey(NOW)).toBe("2026-10");
    expect(monthResetsAt(NOW)).toBe("2026-11-01T00:00:00.000Z");
    expect(monthKey(new Date("2026-12-15T12:00:00Z"))).toBe("2026-12");
    expect(monthResetsAt(new Date("2026-12-15T12:00:00Z"))).toBe("2027-01-01T00:00:00.000Z");
    expect(monthKey(new Date("2026-10-31T23:59:59.999Z"))).toBe("2026-10");
    expect(monthResetsAt(new Date("2026-10-31T23:59:59.999Z"))).toBe("2026-11-01T00:00:00.000Z");
  });
  it("buckets minutes and counts seconds to the next one", () => {
    expect(minuteWindow(NOW)).toBe(String(Math.floor(NOW.getTime() / 60_000)));
    expect(secondsToNextMinute(NOW)).toBe(30);
    expect(secondsToNextMinute(new Date("2026-10-31T23:59:00.000Z"))).toBe(60);
  });
  it("names the first-party client", () => {
    expect(firstPartyClientId("vault.example.test")).toBe("https://vault.example.test/app/oauth-client.json");
  });
});

describe("decide", () => {
  it("allows and counts every kind for a calm call under quota", () => {
    expect(decide({ entitlements: PLANS.pro, usage: zero, rates: calm, spec: semantic, now: NOW })).toEqual({
      allow: true,
      count: ["operation", "semantic_search"],
    });
  });

  it("rate-limits the 61st operation in a minute before anything else", () => {
    const d = decide({ entitlements: PLANS.pro, usage: zero, rates: { ...calm, operations: 61 }, spec: read, now: NOW });
    expect(d).toMatchObject({ allow: false, error: { code: "RATE_LIMITED", fields: { limit: 60, window: "minute", retryAfterSeconds: 30 } } });
  });

  it("exhausts semantic searches on free but not on paid plans", () => {
    const free = decide({ entitlements: PLANS.free, usage: { ...zero, semanticSearches: 200 }, rates: calm, spec: semantic, now: NOW });
    expect(free).toMatchObject({ allow: false, error: { code: "QUOTA_EXCEEDED", fields: { quota: "semanticSearches", limit: 200 } } });
    const pro = decide({ entitlements: PLANS.pro, usage: { ...zero, semanticSearches: 999_999 }, rates: calm, spec: semantic, now: NOW });
    expect(pro).toEqual({ allow: true, count: ["operation", "semantic_search"] });
  });

  it("refuses writes once agent operations are exhausted, naming the reset", () => {
    const d = decide({ entitlements: PLANS.free, usage: { ...zero, agentOperations: 500 }, rates: calm, spec: write, now: NOW });
    expect(d).toMatchObject({
      allow: false,
      error: { code: "QUOTA_EXCEEDED", fields: { quota: "agentOperations", used: 500, limit: 500, resetsAt: "2026-11-01T00:00:00.000Z", plan: "free" } },
    });
    expect((d as { error: { message: string } }).error.message).toContain("2026-11-01T00:00:00.000Z");
  });

  it("lets the first read-only call per minute through uncounted after exhaustion, refuses the second", () => {
    const exhausted = { ...zero, agentOperations: 500 };
    const first = decide({ entitlements: PLANS.free, usage: exhausted, rates: { ...calm, trickle: 1 }, spec: read, now: NOW });
    expect(first).toEqual({ allow: true, count: [] });
    const second = decide({ entitlements: PLANS.free, usage: exhausted, rates: { ...calm, trickle: 2 }, spec: read, now: NOW });
    expect(second).toMatchObject({ allow: false, error: { code: "QUOTA_EXCEEDED", fields: { quota: "agentOperations" } } });
    expect((second as { error: { message: string } }).error.message).toContain("one per minute");
  });

  it("trickle still counts the non-operation kinds a trickled semantic_search consumes", () => {
    const exhausted = { ...zero, agentOperations: 500 };
    const d = decide({ entitlements: PLANS.free, usage: exhausted, rates: { ...calm, trickle: 1 }, spec: semantic, now: NOW });
    expect(d).toEqual({ allow: true, count: ["semantic_search"] });
  });

  it("honours overrides (a tenant given extra semantic searches)", () => {
    const ent = resolveEntitlements("free", { monthlySemanticSearches: 5 });
    const d = decide({ entitlements: ent, usage: { ...zero, semanticSearches: 4 }, rates: calm, spec: semantic, now: NOW });
    expect(d).toEqual({ allow: true, count: ["operation", "semantic_search"] });
  });
});
