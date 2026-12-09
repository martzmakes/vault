// The OpenAI extension capabilities this server advertises (OpenAI MCP
// extensions spec, "Server Capabilities"): under `capabilities.extensions`
// for 2026-07-28 `server/discover`, and mirrored under the legacy
// `capabilities.experimental` for 2025-11-25 `initialize`. Shared by
// buildServer (server.ts) and the discover/initialize response patch
// (discover-patch.ts), so the two can never disagree.
import { MENTIONS_SEARCH_TOOL } from "./mentions.js";
import { SETTINGS_READ_TOOL, SETTINGS_UPDATE_TOOL } from "./settings.js";

export const OPENAI_EXTENSIONS: Record<string, Record<string, unknown>> = {
  "openai/ui": {},
  "openai/settings": { readTool: SETTINGS_READ_TOOL, updateTool: SETTINGS_UPDATE_TOOL },
  "openai/mentions": { searchTool: MENTIONS_SEARCH_TOOL },
};
