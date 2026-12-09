import { describe, expect, it } from "vitest";
import { siteSettingsFromEnv } from "../lib/site.js";

describe("siteSettingsFromEnv (lib/site.ts)", () => {
  it("leaves every link unset when the deployment sets nothing", () => {
    expect(siteSettingsFromEnv({})).toEqual({ contactEmail: undefined, supportEmail: undefined, repoUrl: undefined });
    expect(siteSettingsFromEnv({ CONTACT_EMAIL: "  ", REPO_URL: "" })).toEqual({
      contactEmail: undefined,
      supportEmail: undefined,
      repoUrl: undefined,
    });
  });

  it("reads each value and falls back to the contact address for support", () => {
    expect(siteSettingsFromEnv({ CONTACT_EMAIL: "hello@example.com", REPO_URL: "https://github.com/example/vault" })).toEqual({
      contactEmail: "hello@example.com",
      supportEmail: "hello@example.com",
      repoUrl: "https://github.com/example/vault",
    });
    expect(siteSettingsFromEnv({ CONTACT_EMAIL: "hello@example.com", SUPPORT_EMAIL: "support@example.com" }).supportEmail).toBe(
      "support@example.com",
    );
  });

  it("fails on a malformed value instead of rendering it", () => {
    expect(() => siteSettingsFromEnv({ CONTACT_EMAIL: "Vault <hello@example.com>" })).toThrow(/CONTACT_EMAIL/);
    expect(() => siteSettingsFromEnv({ SUPPORT_EMAIL: "support" })).toThrow(/SUPPORT_EMAIL/);
    expect(() => siteSettingsFromEnv({ REPO_URL: "http://github.com/example/vault" })).toThrow(/REPO_URL/);
    expect(() => siteSettingsFromEnv({ REPO_URL: 'https://example.com/"onmouseover' })).toThrow(/REPO_URL/);
  });
});
