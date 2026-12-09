// Vault path validation and key building. No AWS calls here — see
// docs/architecture.md.
import { createHash } from "node:crypto";

export class VaultPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultPathError";
  }
}

const MAX_PATH_BYTES = 1024;

/**
 * Validate and normalize a user-supplied vault-relative path.
 * - Converts backslashes to forward slashes.
 * - Strips a leading "./".
 * - Rejects: empty input, absolute paths (leading "/"), "..' segments,
 *   "//" (empty segments), control characters (including NUL), and
 *   paths over 1024 bytes (UTF-8).
 */
export function normalizeVaultPath(input: string): string {
  if (typeof input !== "string" || input.length === 0) {
    throw new VaultPathError("path must be a non-empty string");
  }

  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) {
    throw new VaultPathError("path contains control characters");
  }

  if (Buffer.byteLength(input, "utf8") > MAX_PATH_BYTES) {
    throw new VaultPathError(`path exceeds ${MAX_PATH_BYTES} bytes`);
  }

  let normalized = input.replace(/\\/g, "/");

  if (normalized.startsWith("/")) {
    throw new VaultPathError("path must be relative, not absolute");
  }

  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  if (normalized.length === 0) {
    throw new VaultPathError("path must be a non-empty string");
  }

  if (normalized.includes("//")) {
    throw new VaultPathError("path contains an empty segment (//)");
  }

  const segments = normalized.split("/");
  for (const segment of segments) {
    if (segment === "..") {
      throw new VaultPathError("path must not traverse above the vault root");
    }
  }

  return normalized;
}

export function vaultKey(tenantId: string, vaultId: string, kind: "vault" | "index" | "imports" | "exports", path: string): string {
  return `tenants/${tenantId}/vaults/${vaultId}/${kind}/${path}`;
}

export function noteId(path: string): string {
  const normalized = normalizeVaultPath(path);
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}
