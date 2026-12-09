import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const { handler } = require("../../lib/edge/restore-www-authenticate.js") as {
  handler: (event: unknown) => Promise<{ status: string; headers: Record<string, Array<{ key: string; value: string }>> }>;
};

function originResponse(headers: Record<string, Array<{ key: string; value: string }>>, status = "401") {
  return { Records: [{ cf: { config: { eventType: "origin-response" }, request: {}, response: { status, headers } } }] };
}

describe("RestoreWwwAuthenticate edge handler", () => {
  it("renames x-amzn-remapped-www-authenticate back to WWW-Authenticate", async () => {
    const value = 'Bearer resource_metadata="https://vault.example.test/.well-known/oauth-protected-resource"';
    const res = await handler(
      originResponse({
        "x-amzn-remapped-www-authenticate": [{ key: "x-amzn-Remapped-WWW-Authenticate", value }],
        "content-type": [{ key: "Content-Type", value: "application/json" }],
      }),
    );
    expect(res.headers["www-authenticate"]).toEqual([{ key: "WWW-Authenticate", value }]);
    expect(res.headers["x-amzn-remapped-www-authenticate"]).toBeUndefined();
    expect(res.headers["content-type"]).toEqual([{ key: "Content-Type", value: "application/json" }]);
    expect(res.status).toBe("401");
  });

  it("leaves an existing WWW-Authenticate header alone", async () => {
    const res = await handler(
      originResponse({
        "www-authenticate": [{ key: "WWW-Authenticate", value: "Bearer original" }],
        "x-amzn-remapped-www-authenticate": [{ key: "x-amzn-Remapped-WWW-Authenticate", value: "Bearer remapped" }],
      }),
    );
    expect(res.headers["www-authenticate"]).toEqual([{ key: "WWW-Authenticate", value: "Bearer original" }]);
  });

  it("is a no-op for responses without the remapped header", async () => {
    const headers = { "content-type": [{ key: "Content-Type", value: "text/html" }] };
    const res = await handler(originResponse({ ...headers }, "200"));
    expect(res.headers).toEqual(headers);
  });
});
