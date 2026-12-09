import { describe, expect, it } from "vitest";
import { GB, isPlanId, MB, PLANS, resolveEntitlements } from "../lib/plans.js";

describe("plans", () => {
  it("prints the decided limits for each plan", () => {
    expect(PLANS.free).toMatchObject({
      plan: "free",
      maxVaults: 1,
      attachmentStorageBytes: 0,
      maxFileSizeBytes: 0,
      maxTextBytesPerVault: 250 * MB,
      monthlyAgentOperations: 500,
      semanticSearchMode: "recent-text",
      semanticRecentTextBytes: 25 * MB,
      monthlySemanticSearches: 200,
      monthlyEmbedBytes: 25 * MB,
      versionHistoryDays: 7,
      attachmentIndexing: "none",
      monthlyOcrPages: 0,
      monthlyTranscriptionMinutes: 0,
      monthlyEgressBytes: 0,
      operationsPerMinute: 60,
    });
    expect(PLANS.personal).toMatchObject({
      plan: "personal",
      maxVaults: 5,
      attachmentStorageBytes: 10 * GB,
      maxFileSizeBytes: 100 * MB,
      maxTextBytesPerVault: 1 * GB,
      monthlyAgentOperations: 10_000,
      semanticSearchMode: "full",
      semanticRecentTextBytes: null,
      monthlySemanticSearches: null,
      monthlyEmbedBytes: 250 * MB,
      versionHistoryDays: 90,
      attachmentIndexing: "documents",
      monthlyOcrPages: 1_000,
      monthlyTranscriptionMinutes: 0,
      monthlyEgressBytes: 10 * GB,
    });
    expect(PLANS.pro).toMatchObject({
      plan: "pro",
      maxVaults: 25,
      attachmentStorageBytes: 50 * GB,
      maxFileSizeBytes: 500 * MB,
      maxTextBytesPerVault: 1 * GB,
      monthlyAgentOperations: 50_000,
      semanticSearchMode: "full",
      monthlySemanticSearches: null,
      monthlyEmbedBytes: 500 * MB,
      versionHistoryDays: 365,
      attachmentIndexing: "documents+media",
      monthlyOcrPages: 2_000,
      monthlyTranscriptionMinutes: 200,
      monthlyEgressBytes: 50 * GB,
    });
  });

  it("merges overrides left to right on top of the plan defaults", () => {
    const resolved = resolveEntitlements("free", { monthlyAgentOperations: 1_000 }, undefined, { monthlySemanticSearches: 5 });
    expect(resolved.plan).toBe("free");
    expect(resolved.monthlyAgentOperations).toBe(1_000);
    expect(resolved.monthlySemanticSearches).toBe(5);
    expect(resolved.maxVaults).toBe(1);
    // Defaults are not mutated.
    expect(PLANS.free.monthlyAgentOperations).toBe(500);
  });

  it("recognises plan ids", () => {
    expect(isPlanId("pro")).toBe(true);
    expect(isPlanId("enterprise")).toBe(false);
    expect(isPlanId(undefined)).toBe(false);
  });
});
