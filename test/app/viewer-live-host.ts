// Browser-side MCP Apps host for test/app/viewer-live.e2e.test.ts: like
// viewer-host.ts, but advertising the OpenAI host capabilities the live
// viewer feature-detects (ui/update-model-context, ui/message, and
// experimental["openai/resource"] for the .md file entrypoint), recording
// what the viewer sends, and serving a host-owned file through
// resources/read, resources/subscribe and openai/resources/write.
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolRequest, CallToolResult } from "@modelcontextprotocol/client";
import { z } from "zod";

interface HostFile {
  text: string;
  etag: number;
}

interface HostWindow extends Window {
  __callServerTool: (params: CallToolRequest["params"]) => Promise<CallToolResult>;
  __appInitialized?: boolean;
  __hostError?: string;
  __deliverToolResult: (args: Record<string, unknown>, result: CallToolResult) => Promise<void>;
  __modelContexts: unknown[];
  __messages: unknown[];
  __resourceReads: unknown[];
  __subscriptions: string[];
  __resourceWrites: unknown[];
  __hostFiles: Record<string, HostFile>;
  __setHostFile: (uri: string, text: string) => void;
  __notifyResourceUpdated: (uri: string) => Promise<void>;
  __hostContextChange: (params: Record<string, unknown>) => Promise<void>;
}

const w = window as unknown as HostWindow;
w.__modelContexts = [];
w.__messages = [];
w.__resourceReads = [];
w.__subscriptions = [];
w.__resourceWrites = [];
w.__hostFiles = {};

const iframe = document.getElementById("app") as HTMLIFrameElement;

const bridge = new AppBridge(
  null,
  { name: "viewer-live-e2e-host", version: "0.0.0" },
  {
    serverTools: {},
    openLinks: {},
    updateModelContext: { text: {}, structuredContent: {} },
    message: { text: {} },
    experimental: { "openai/resource": {}, "openai/modelContext": {}, "openai/message": {} },
  },
);

bridge.oncalltool = async (params) => w.__callServerTool(params);
bridge.oninitialized = () => {
  w.__appInitialized = true;
};
bridge.onupdatemodelcontext = async (params) => {
  w.__modelContexts.push(params);
  return {};
};
// Registered raw (passthrough) rather than via `onmessage`: AppBridge's
// ui/message schema strips params-level `_meta`, which is exactly where the
// OpenAI extension's `openai/message` options travel; a real host reads them.
bridge.setRequestHandler("ui/message", { params: z.object({}).passthrough() }, async (params) => {
  w.__messages.push(params);
  return {};
});
bridge.onreadresource = async (params) => {
  w.__resourceReads.push(params);
  const file = w.__hostFiles[params.uri];
  if (!file) throw new Error(`no host file ${params.uri}`);
  return {
    contents: [
      { uri: params.uri, mimeType: "text/markdown", text: file.text, _meta: { "openai/resource": { etag: `v${file.etag}`, writable: true } } },
    ],
  };
};
bridge.setRequestHandler("resources/subscribe", { params: z.object({ uri: z.string() }).passthrough() }, async (params) => {
  w.__subscriptions.push((params as { uri: string }).uri);
  return {};
});
bridge.setRequestHandler(
  "openai/resources/write",
  { params: z.object({ uri: z.string(), text: z.string().optional(), ifMatch: z.string().optional() }).passthrough() },
  async (raw) => {
    const params = raw as { uri: string; text?: string; ifMatch?: string };
    w.__resourceWrites.push(params);
    const file = w.__hostFiles[params.uri];
    if (!file) throw new Error(`no host file ${params.uri}`);
    if (params.ifMatch !== undefined && params.ifMatch !== `v${file.etag}`) return { outcome: "conflict", etag: `v${file.etag}` };
    file.text = params.text ?? "";
    file.etag += 1;
    return { outcome: "saved", etag: `v${file.etag}` };
  },
);

w.__setHostFile = (uri, text) => {
  const existing = w.__hostFiles[uri];
  w.__hostFiles[uri] = { text, etag: existing ? existing.etag + 1 : 1 };
};
w.__notifyResourceUpdated = (uri) => bridge.notification({ method: "notifications/resources/updated", params: { uri } });
w.__hostContextChange = async (params) => {
  await bridge.sendHostContextChange(params as Parameters<AppBridge["sendHostContextChange"]>[0]);
};

/** Delivers an open_vault_viewer call to the app the way a host does: tool-input, then tool-result. */
w.__deliverToolResult = async (args, result) => {
  await bridge.sendToolInput({ arguments: args });
  await bridge.sendToolResult(result);
};

async function start(): Promise<void> {
  const target = iframe.contentWindow;
  if (!target) throw new Error("iframe has no contentWindow");
  await bridge.connect(new PostMessageTransport(target, target));
  iframe.src = "/viewer.html";
}

start().catch((err: unknown) => {
  w.__hostError = String(err);
});
