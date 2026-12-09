// Shared widget-metadata recipe for the vault-viewer MCP App, the same shape
// the author's other MCP Apps servers render with in Claude and ChatGPT.
// Both the tool and resource registrations (src/mcp/
// tools.ts, src/mcp/server.ts) and the tests import from here so the two
// hosts' metadata can't drift apart:
//
//   - The TOOL's `_meta.ui` carries ONLY `resourceUri` — Claude logs a
//     warning and ignores csp/permissions/domain if present there.
//     `registerAppTool` mirrors it into the legacy flat `ui/resourceUri` key
//     for older-host compat. ChatGPT's tool-side keys (`openai/
//     outputTemplate`, `openai/widgetAccessible`, `openai/toolInvocation`)
//     live in the same namespace and are fine alongside it.
//   - The RESOURCE's `_meta.ui` carries `domain`/`permissions`/`csp`.
//     Claude Desktop strictly validates `domain` as the bare (no-scheme)
//     hashed sandbox hostname derived from the MCP endpoint URL:
//     `sha256(mcpUrl).hex.slice(0, 32) + ".claudemcpcontent.com"`. A verified
//     public HTTPS URL there instead produces "Invalid ui.domain format" and
//     Claude silently declines to render. ChatGPT ignores `ui.*` and instead
//     reads `openai/widgetCSP` (snake_case keys) off the resource, plus
//     `openai/widgetPrefersBorder`.
import { createHash } from "node:crypto";

export const VIEWER_RESOURCE_URI = "ui://obsidian-vault/viewer";

/** process.env.PUBLIC_HOST, read lazily so each registration picks up the current value; "localhost" in tests. */
function publicHost(): string {
  return process.env.PUBLIC_HOST || "localhost";
}

function publicUrl(): string {
  return `https://${publicHost()}`;
}

/**
 * Claude's expected widget sandbox domain for a given MCP endpoint URL:
 * `sha256(mcpUrl).hex.slice(0, 32) + ".claudemcpcontent.com"`, bare (no
 * scheme prefix) per Claude Desktop's `ui.domain` validation.
 */
export function widgetSandboxDomain(mcpUrl: string): string {
  return `${createHash("sha256").update(mcpUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`;
}

/**
 * The Vault mark, served by the landing page at /favicon.svg. Used as the
 * `icons` of open_vault_viewer (the first source the OpenAI spec checks for an
 * entrypoint's icon in the sidebar and thread tabs) and of the server itself
 * (the fallback).
 */
export function viewerIcons() {
  return [{ src: `${publicUrl()}/favicon.svg`, mimeType: "image/svg+xml", sizes: ["any"] }];
}

/**
 * Tool `_meta` for `open_vault_viewer`. `ui` carries only `resourceUri`
 * (registerAppTool mirrors it into the legacy `ui/resourceUri` key); the
 * `openai/*` keys are ChatGPT's tool-side knobs: which widget to render
 * (`outputTemplate`), that the tool is widget-bearing (`widgetAccessible`),
 * and the status-line copy (`toolInvocation`).
 */
export function viewerToolMeta() {
  return {
    ui: { resourceUri: VIEWER_RESOURCE_URI },
    "openai/ui": {
      entrypoints: [{ type: "global" }, { type: "thread" }, { type: "file", extensions: [".md"] }],
    },
    "openai/outputTemplate": VIEWER_RESOURCE_URI,
    "openai/widgetAccessible": true,
    "openai/toolInvocation": { invoking: "Opening vault viewer…", invoked: "Vault viewer ready." },
  };
}

/**
 * Resource `_meta` for `ui://obsidian-vault/viewer`. `openai/ui` carries the
 * existing display-mode block; `ui.domain`/`csp`/`permissions` are what
 * Claude reads, and `openai/widgetCSP`/`openai/widgetPrefersBorder` are what
 * ChatGPT reads. Computed at registration time so it reflects the live
 * `PUBLIC_HOST`.
 */
export function viewerResourceMeta() {
  const host = publicUrl();
  const sandboxDomain = widgetSandboxDomain(`${host}/mcp`);
  return {
    "openai/ui": {
      availableDisplayModes: ["inline", "fullscreen"],
      preferredDisplayMode: "fullscreen",
    },
    ui: {
      domain: sandboxDomain,
      permissions: {},
      csp: {
        connectDomains: [host, `https://${sandboxDomain}`],
        resourceDomains: [host],
      },
    },
    "openai/widgetCSP": {
      connect_domains: [host],
      resource_domains: [host],
    },
    "openai/widgetPrefersBorder": true,
  };
}
