// Only the pure prefix-normalization helper is tested here: main() talks to
// real AWS clients and is guarded to run only when this file is invoked
// directly (see scripts/reindex.ts), so importing the module for its helper
// does not hit the network.
import { describe, expect, it } from "vitest";
import { normalizePrefix, vaultRoot } from "../../scripts/reindex.js";

describe("normalizePrefix", () => {
  it("leaves the empty prefix (whole vault) and an already-slash-terminated prefix alone", () => {
    expect(normalizePrefix("")).toBe("");
    expect(normalizePrefix("Projects/")).toBe("Projects/");
    expect(normalizePrefix("Projects/Sub/")).toBe("Projects/Sub/");
  });

  it("appends a trailing slash so a folder prefix can't also match a sibling with the same leading characters", () => {
    expect(normalizePrefix("Projects")).toBe("Projects/");
    expect(normalizePrefix("Projects/Sub")).toBe("Projects/Sub/");
  });
});

describe("vaultRoot", () => {
  it("builds the per-vault reindex prefix: tenants/<t>/vaults/<v>/vault/<prefix>", () => {
    expect(vaultRoot("t1", "v1", "")).toBe("tenants/t1/vaults/v1/vault/");
    expect(vaultRoot("t1", "v1", "Projects")).toBe("tenants/t1/vaults/v1/vault/Projects/");
    expect(vaultRoot("t1", "v1", "Projects/Sub/")).toBe("tenants/t1/vaults/v1/vault/Projects/Sub/");
  });
});
