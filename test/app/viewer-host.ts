// Browser-side MCP Apps host for test/app/viewer.e2e.test.ts. Bundled with
// esbuild at test time and served next to the viewer. It embeds the viewer
// (VIEWER_HTML) in an iframe and runs the real host side of the protocol with
// @modelcontextprotocol/ext-apps/app-bridge's AppBridge over a
// PostMessageTransport. AppBridge is built without an MCP Client: its
// `oncalltool` forwards each tools/call from the app to
// `window.__callServerTool`, which the test exposes from Node (Playwright
// exposeFunction) and backs with the real McpServer (buildServer + fakes)
// over an InMemoryTransport.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolRequest, CallToolResult } from "@modelcontextprotocol/client";

interface HostWindow extends Window {
  __callServerTool: (params: CallToolRequest["params"]) => Promise<CallToolResult>;
  __appInitialized?: boolean;
  __hostError?: string;
  __deliverToolResult: (args: Record<string, unknown>, result: CallToolResult) => Promise<void>;
}

const w = window as unknown as HostWindow;
const iframe = document.getElementById("app") as HTMLIFrameElement;

const bridge = new AppBridge(
  null,
  { name: "viewer-e2e-host", version: "0.0.0" },
  { serverTools: {}, openLinks: {} },
);

bridge.oncalltool = async (params) => w.__callServerTool(params);
bridge.oninitialized = () => {
  w.__appInitialized = true;
};

/** Delivers an open_vault_viewer call to the app the way a host does: tool-input, then tool-result. */
w.__deliverToolResult = async (args, result) => {
  await bridge.sendToolInput({ arguments: args });
  await bridge.sendToolResult(result);
};

async function start(): Promise<void> {
  // Connect before the viewer loads so its ui/initialize request is heard.
  const target = iframe.contentWindow;
  if (!target) throw new Error("iframe has no contentWindow");
  await bridge.connect(new PostMessageTransport(target, target));
  iframe.src = "/viewer.html";
}

start().catch((err: unknown) => {
  w.__hostError = String(err);
});
