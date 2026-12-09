import { describe, expect, it } from "vitest";
import { viewerResourceMeta, viewerToolMeta, VIEWER_RESOURCE_URI, widgetSandboxDomain } from "../../src/mcp/widget-meta.js";

describe("widget-meta", () => {
  describe("widgetSandboxDomain", () => {
    it("hashes a known MCP URL to the expected Claude sandbox domain", () => {
      // sha256("https://vault.martzmakes.com/mcp").hex.slice(0, 32) +
      // ".claudemcpcontent.com", Claude's sandbox-domain recipe. The author's
      // public host stays here on purpose: the expected hash is derived from it.
      expect(widgetSandboxDomain("https://vault.martzmakes.com/mcp")).toBe(
        "b766922e537ceead6b7ae840020525a0.claudemcpcontent.com",
      );
    });

    it("is a pure function of its input (same URL, same domain; different URL, different domain)", () => {
      expect(widgetSandboxDomain("https://vault.martzmakes.com/mcp")).toBe(
        widgetSandboxDomain("https://vault.martzmakes.com/mcp"),
      );
      expect(widgetSandboxDomain("https://vault.martzmakes.com/mcp")).not.toBe(
        widgetSandboxDomain("https://other.example.com/mcp"),
      );
    });

    it("never includes a scheme prefix — Claude Desktop rejects a non-bare ui.domain", () => {
      expect(widgetSandboxDomain("https://vault.martzmakes.com/mcp")).not.toMatch(/^https?:\/\//);
    });
  });

  describe("viewerToolMeta", () => {
    it("carries only resourceUri on ui, plus the ChatGPT tool-side keys", () => {
      const meta = viewerToolMeta();
      expect(Object.keys(meta.ui)).toEqual(["resourceUri"]);
      expect(meta.ui.resourceUri).toBe(VIEWER_RESOURCE_URI);
      expect(meta["openai/outputTemplate"]).toBe(VIEWER_RESOURCE_URI);
      expect(meta["openai/widgetAccessible"]).toBe(true);
      expect(meta["openai/toolInvocation"]).toEqual({
        invoking: "Opening vault viewer…",
        invoked: "Vault viewer ready.",
      });
    });
  });

  describe("viewerResourceMeta", () => {
    it("reads PUBLIC_HOST lazily, computing the hashed domain for that host's /mcp endpoint", () => {
      const previous = process.env.PUBLIC_HOST;
      process.env.PUBLIC_HOST = "vault.martzmakes.com";
      try {
        const meta = viewerResourceMeta();
        expect(meta.ui.domain).toBe("b766922e537ceead6b7ae840020525a0.claudemcpcontent.com");
        expect(meta.ui.permissions).toEqual({});
        expect(meta.ui.csp).toEqual({
          connectDomains: [
            "https://vault.martzmakes.com",
            "https://b766922e537ceead6b7ae840020525a0.claudemcpcontent.com",
          ],
          resourceDomains: ["https://vault.martzmakes.com"],
        });
        expect(meta["openai/widgetCSP"]).toEqual({
          connect_domains: ["https://vault.martzmakes.com"],
          resource_domains: ["https://vault.martzmakes.com"],
        });
        expect(meta["openai/widgetPrefersBorder"]).toBe(true);
        expect(meta["openai/ui"]).toEqual({
          availableDisplayModes: ["inline", "fullscreen"],
          preferredDisplayMode: "fullscreen",
        });
      } finally {
        if (previous === undefined) delete process.env.PUBLIC_HOST;
        else process.env.PUBLIC_HOST = previous;
      }
    });

    it("defaults to localhost when PUBLIC_HOST is unset", () => {
      const previous = process.env.PUBLIC_HOST;
      delete process.env.PUBLIC_HOST;
      try {
        const meta = viewerResourceMeta();
        expect(meta.ui.csp.connectDomains[0]).toBe("https://localhost");
      } finally {
        if (previous === undefined) delete process.env.PUBLIC_HOST;
        else process.env.PUBLIC_HOST = previous;
      }
    });
  });
});
