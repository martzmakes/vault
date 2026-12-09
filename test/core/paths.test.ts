import { describe, expect, it } from "vitest";
import { normalizeVaultPath, vaultKey, noteId, VaultPathError } from "../../src/core/paths.js";

describe("normalizeVaultPath", () => {
  it("normalizes a plain relative path unchanged", () => {
    expect(normalizeVaultPath("Projects/Thornrail.md")).toBe("Projects/Thornrail.md");
  });

  it("strips a leading ./", () => {
    expect(normalizeVaultPath("./Projects/Thornrail.md")).toBe("Projects/Thornrail.md");
  });

  it("converts Windows backslashes to forward slashes", () => {
    expect(normalizeVaultPath("Projects\\Thornrail.md")).toBe("Projects/Thornrail.md");
  });

  it("throws VaultPathError on parent traversal", () => {
    expect(() => normalizeVaultPath("../../tenants/other/vault/x.md")).toThrow(VaultPathError);
    expect(() => normalizeVaultPath("a/../../b.md")).toThrow(VaultPathError);
  });

  it("throws VaultPathError on an absolute path", () => {
    expect(() => normalizeVaultPath("/abs.md")).toThrow(VaultPathError);
  });

  it("throws VaultPathError on an empty path", () => {
    expect(() => normalizeVaultPath("")).toThrow(VaultPathError);
  });

  it("throws VaultPathError on a double slash", () => {
    expect(() => normalizeVaultPath("a//b.md")).toThrow(VaultPathError);
  });

  it("throws VaultPathError on control characters, including NUL", () => {
    expect(() => normalizeVaultPath("a\0b.md")).toThrow(VaultPathError);
    expect(() => normalizeVaultPath("a\nb.md")).toThrow(VaultPathError);
  });

  it("throws VaultPathError on paths longer than 1024 bytes", () => {
    const long = "a".repeat(1025) + ".md";
    expect(() => normalizeVaultPath(long)).toThrow(VaultPathError);
  });

  it("does not throw at exactly 1024 bytes", () => {
    const exact = "a".repeat(1021) + ".md"; // 1021 + 3 = 1024
    expect(() => normalizeVaultPath(exact)).not.toThrow();
  });
});

describe("vaultKey", () => {
  it("vaultKey builds the per-vault layout", () => {
    expect(vaultKey("t1", "v1", "vault", "Notes/a.md")).toBe("tenants/t1/vaults/v1/vault/Notes/a.md");
    expect(vaultKey("t1", "v1", "index", "graph.json.gz")).toBe("tenants/t1/vaults/v1/index/graph.json.gz");
    expect(vaultKey("t1", "v1", "vault", "")).toBe("tenants/t1/vaults/v1/vault/");
  });

  it("accepts the imports and exports kinds added for import/export job zips", () => {
    expect(vaultKey("t1", "v1", "imports", "20261003T140000Z-0000aaaa.zip")).toBe(
      "tenants/t1/vaults/v1/imports/20261003T140000Z-0000aaaa.zip",
    );
    expect(vaultKey("t1", "v1", "exports", "20261003T140000Z-0000aaaa.zip")).toBe(
      "tenants/t1/vaults/v1/exports/20261003T140000Z-0000aaaa.zip",
    );
  });
});

describe("noteId", () => {
  it("is a hex sha-256 digest of the normalized path", () => {
    const id = noteId("Projects/Thornrail.md");
    expect(id).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is stable across calls for the same path", () => {
    expect(noteId("Projects/Thornrail.md")).toBe(noteId("Projects/Thornrail.md"));
  });

  it("differs for different paths", () => {
    expect(noteId("Projects/Thornrail.md")).not.toBe(noteId("Projects/Other.md"));
  });
});
