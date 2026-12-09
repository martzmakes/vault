// Plans are data. Every limit the product enforces is a field here (spec
// section 5: no plan constants anywhere else). Values are the owner's
// decisions of 2026-10-02 in docs/pricing.md. A PLAN#<id> row or a
// tenant's `overrides` can change any field without a deploy.
export const MB = 1_000_000;
export const GB = 1_000 * MB;

export type PlanId = "free" | "personal" | "pro";

export interface Entitlements {
  plan: PlanId;
  maxVaults: number;
  /** 0 = attachments are not on this plan (Free is text only). */
  attachmentStorageBytes: number;
  /** 0 = notes only. */
  maxFileSizeBytes: number;
  /** Full-text fair use per vault. */
  maxTextBytesPerVault: number;
  monthlyAgentOperations: number;
  semanticSearchMode: "recent-text" | "full";
  /** Text covered by semantic search in `recent-text` mode; null in `full`. */
  semanticRecentTextBytes: number | null;
  /** null = reported, not limited. */
  monthlySemanticSearches: number | null;
  /** Progressive indexing budget for bulk imports (recorded, not enforced yet). */
  monthlyEmbedBytes: number;
  versionHistoryDays: number;
  attachmentIndexing: "none" | "documents" | "documents+media";
  monthlyOcrPages: number;
  monthlyTranscriptionMinutes: number;
  /** Egress fair use; 0 on Free because it has no attachments. */
  monthlyEgressBytes: number;
  operationsPerMinute: number;
}

export type EntitlementOverrides = Partial<Omit<Entitlements, "plan">>;

export const PLANS: Record<PlanId, Entitlements> = {
  free: {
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
  },
  personal: {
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
    operationsPerMinute: 60,
  },
  pro: {
    plan: "pro",
    maxVaults: 25,
    attachmentStorageBytes: 50 * GB,
    maxFileSizeBytes: 500 * MB,
    maxTextBytesPerVault: 1 * GB,
    monthlyAgentOperations: 50_000,
    semanticSearchMode: "full",
    semanticRecentTextBytes: null,
    monthlySemanticSearches: null,
    monthlyEmbedBytes: 500 * MB,
    versionHistoryDays: 365,
    attachmentIndexing: "documents+media",
    monthlyOcrPages: 2_000,
    monthlyTranscriptionMinutes: 200,
    monthlyEgressBytes: 50 * GB,
    operationsPerMinute: 60,
  },
};

export function isPlanId(value: unknown): value is PlanId {
  return value === "free" || value === "personal" || value === "pro";
}

/** Plan defaults, then each override object applied left to right (undefined entries skipped). */
export function resolveEntitlements(plan: PlanId, ...overrides: Array<EntitlementOverrides | undefined>): Entitlements {
  let resolved: Entitlements = { ...PLANS[plan] };
  for (const o of overrides) {
    if (!o) continue;
    resolved = { ...resolved, ...o, plan };
  }
  return resolved;
}
