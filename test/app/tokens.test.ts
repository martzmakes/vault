import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { generateTokensModule } from "../../scripts/build-tokens.js";
import { FAVICON_SVG, VAULT_MARK_SVG, VAULT_TOKENS_CSS } from "../../src/generated/vault-tokens.js";
import { resolveInitialTheme, THEME_BOOT_SCRIPT } from "../../app/shared/theme.js";
import { vaultMarkSvg } from "../../app/shared/mark.js";

describe("vault tokens", () => {
  it("the committed generated module is current", () => {
    expect(readFileSync("src/generated/vault-tokens.ts", "utf8")).toBe(generateTokensModule());
  });
  it("carries both themes and the brass accent", () => {
    expect(VAULT_TOKENS_CSS).toContain('[data-theme="light"]');
    expect(VAULT_TOKENS_CSS).toMatch(/--accent:\s*var\(--brand\)/);
    expect(VAULT_TOKENS_CSS).toContain("#E3A64A");
  });
  it("embeds the marks without metadata", () => {
    expect(FAVICON_SVG).toContain('viewBox="0 0 16 16"');
    expect(VAULT_MARK_SVG).toContain('viewBox="0 0 32 32"');
    expect(FAVICON_SVG).not.toContain("<metadata");
  });
  it("theme resolution prefers the stored value, then the OS, then dark", () => {
    expect(resolveInitialTheme({ getItem: () => "light" }, false)).toBe("light");
    expect(resolveInitialTheme({ getItem: () => null }, true)).toBe("light");
    expect(resolveInitialTheme({ getItem: () => null }, false)).toBe("dark");
    expect(resolveInitialTheme(null, false)).toBe("dark");
    expect(THEME_BOOT_SCRIPT).toContain("vault.theme");
  });
  it("renders a themed inline mark", () => {
    const svg = vaultMarkSvg(22);
    expect(svg).toContain('width="22"');
    expect(svg).toContain("var(--accent)");
    expect(svg).toContain('aria-hidden="true"');
  });
});
