import { Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { buildViewerHtml } from "../../scripts/build-app.js";
import { VIEWER_HTML } from "../../src/mcp/viewer.html.js";

const inlineScript = (html: string) => html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));

describe("build-app", () => {
  it("bundles the vault viewer into a single self-contained HTML document", async () => {
    const html = await buildViewerHtml();

    expect(html.toLowerCase()).toContain("<!doctype html>");

    // The ext-apps handshake: App.connect() sends a `ui/initialize` request.
    // Its presence proves the real @modelcontextprotocol/ext-apps App class
    // (not a stub) was bundled into the inline script.
    expect(html).toContain("ui/initialize");

    // Fully self-contained: no externally-hosted scripts or stylesheets.
    expect(html).not.toMatch(/src="http/);
    expect(html).not.toMatch(/href="http/);
  }, 30000);

  it("emits an inline script that parses, both freshly built and in the committed VIEWER_HTML", async () => {
    // Regression: a string replacement expanded the bundle's "$`" sequences
    // into the template HTML, leaving a script that threw a SyntaxError.
    const built = await buildViewerHtml();
    for (const html of [built, VIEWER_HTML]) {
      expect(() => new Script(inlineScript(html))).not.toThrow();
    }
    // The committed module is the current build (rerun `npm run build:app`).
    expect(VIEWER_HTML).toBe(built);
  }, 30000);
});
