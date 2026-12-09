// MCP server factory: wires the vault tools (see tools.ts for the count and
// list) plus the vault-viewer opener tool and its backing UI resource onto a
// fresh McpServer per request.
import { McpServer, type ServerCapabilities } from "@modelcontextprotocol/server";
import { EXTENSION_ID, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import type { AuthContext } from "../core/types.js";
import type { Deps } from "./deps.js";
import { registerVaultTools, VIEWER_MIME_TYPE, VIEWER_RESOURCE_URI } from "./tools.js";
import { VIEWER_HTML } from "./viewer.html.js";
import { viewerIcons, viewerResourceMeta } from "./widget-meta.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { OPENAI_EXTENSIONS } from "./capabilities.js";

export const SERVER_INFO = { name: "obsidian-vault", version: "0.1.0" };

// The spec's ServerCapabilitiesSchema (as of @modelcontextprotocol/server
// 2.2.0) only recognizes experimental/logging/completions/prompts/resources/
// tools/tasks/extensions — there is no top-level "events" field. We still
// pass it per the task brief (an `events` MCP extension method handler lives
// in src/mcp/events.ts, outside this factory) via a cast, since the TS type
// (and the schema a client parses InitializeResult.capabilities through)
// rejects/strips unknown top-level keys. See task-5-report.md for what was
// observed at runtime.
//
// `extensions` declares both the MCP Apps extension
// ("io.modelcontextprotocol/ui", which MCP Apps hosts check before rendering
// the viewer) and the OpenAI extensions in capabilities.ts (openai/ui,
// openai/settings, openai/mentions), which are also mirrored under the
// legacy `experimental` key for 2025-11-25 `initialize` clients.
const CAPABILITIES = {
  tools: {},
  resources: {},
  extensions: {
    [EXTENSION_ID]: { mimeTypes: [VIEWER_MIME_TYPE] },
    ...OPENAI_EXTENSIONS,
  },
  experimental: { ...OPENAI_EXTENSIONS },
  events: {},
} as unknown as ServerCapabilities;

export function buildServer(ctx: AuthContext, deps: Deps): McpServer {
  // serverInfo.icons: the OpenAI spec's fallback icon for this server's entrypoints.
  const server = new McpServer({ ...SERVER_INFO, title: "Vault", icons: viewerIcons() }, { capabilities: CAPABILITIES, instructions: SERVER_INSTRUCTIONS });

  registerVaultTools(server, ctx, deps);

  registerAppResource(
    server,
    "vault_viewer",
    VIEWER_RESOURCE_URI,
    {
      title: "Vault Viewer",
      mimeType: VIEWER_MIME_TYPE,
      // viewerResourceMeta() (src/mcp/widget-meta.ts) is the single source of
      // truth for this resource's metadata shape: the existing openai/ui
      // display-mode block, plus Claude's ui.domain/csp/permissions and
      // ChatGPT's openai/widgetCSP/openai/widgetPrefersBorder. Computed here
      // (registration time) so it reflects the live PUBLIC_HOST.
      _meta: viewerResourceMeta(),
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: VIEWER_MIME_TYPE,
          text: VIEWER_HTML,
          // The SDK only merges the registration-time `_meta` (above) into
          // resources/list; resources/read returns exactly what this
          // callback produces, so the same metadata is repeated here (hosts
          // read it from either response, so both carry it).
          _meta: viewerResourceMeta(),
        },
      ],
    }),
  );

  return server;
}
