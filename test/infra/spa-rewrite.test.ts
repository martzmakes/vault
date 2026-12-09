// Unit test for the CloudFront Function source in lib/cloudfront/spa-rewrite.js.
// CloudFront Functions JS 2.0 code is a plain top-level `handler` function
// with no module system, so it can't be `import`ed directly -- we load the
// file's text and evaluate it with `new Function`, exactly as the plan
// prescribes, then call `handler` the way CloudFront would.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sourcePath = fileURLToPath(new URL("../../lib/cloudfront/spa-rewrite.js", import.meta.url));
const source = readFileSync(sourcePath, "utf8");
// eslint-disable-next-line no-new-func
const handler = new Function(`${source}\nreturn handler;`)() as (event: {
  request: { uri: string };
}) => { uri: string };

function event(uri: string): { request: { uri: string } } {
  return { request: { uri } };
}

describe("spa-rewrite CloudFront Function", () => {
  it("rewrites the site root to the landing page", () => {
    expect(handler(event("/")).uri).toBe("/index.html");
  });

  it("rewrites the app shell root to the SPA's index.html", () => {
    expect(handler(event("/app/")).uri).toBe("/app/index.html");
  });

  it("rewrites the bare /app (no trailing slash) to the SPA's index.html", () => {
    // The client-side router (app/web/router.ts's appSubPath) treats "/app"
    // and "/app/" identically, and CloudFront's "/app/*" behavior pattern
    // does not match a bare "/app" (it requires the "/app/" prefix), so this
    // request lands in the default behavior with no trailing-slash object to
    // serve unless the function rewrites it too.
    expect(handler(event("/app")).uri).toBe("/app/index.html");
  });

  it("rewrites a client-side note route to the SPA shell", () => {
    expect(handler(event("/app/note/Projects/Foo.md")).uri).toBe("/app/index.html");
  });

  it("rewrites a note route with an encoded space to the SPA shell", () => {
    expect(handler(event("/app/note/Projects/Walnut%20Coffee%20Table.md")).uri).toBe(
      "/app/index.html",
    );
  });

  it("rewrites the OAuth callback route to the SPA shell", () => {
    expect(handler(event("/app/callback")).uri).toBe("/app/index.html");
  });

  it("leaves the CIMD JSON file unchanged", () => {
    expect(handler(event("/app/oauth-client.json")).uri).toBe("/app/oauth-client.json");
  });

  it("leaves the vault mark SVG unchanged", () => {
    expect(handler(event("/app/vault-mark.svg")).uri).toBe("/app/vault-mark.svg");
  });

  it("leaves hashed app assets unchanged", () => {
    expect(handler(event("/app/assets/app-abc.js")).uri).toBe("/app/assets/app-abc.js");
  });

  it("leaves paths outside /app/ unchanged", () => {
    expect(handler(event("/oauth/authorize")).uri).toBe("/oauth/authorize");
  });

  it("leaves /mcp unchanged", () => {
    expect(handler(event("/mcp")).uri).toBe("/mcp");
  });

  it("rewrites /docs and /docs/ to the docs page, leaving its files and look-alike paths alone", () => {
    expect(handler(event("/docs")).uri).toBe("/docs/index.html");
    expect(handler(event("/docs/")).uri).toBe("/docs/index.html");
    expect(handler(event("/docs/index.html")).uri).toBe("/docs/index.html");
    expect(handler(event("/llms.txt")).uri).toBe("/llms.txt");
    expect(handler(event("/icon-512.svg")).uri).toBe("/icon-512.svg");
    expect(handler(event("/docs-old")).uri).toBe("/docs-old");
    expect(handler(event("/documents")).uri).toBe("/documents");
  });
});
