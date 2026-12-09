// Works around an @modelcontextprotocol/server 2.2.0 quirk (see
// task-5-report.md): `ServerCapabilitiesSchema` has no top-level `events`
// field, so a connecting client's parsed `InitializeResult`/`DiscoverResult`
// silently loses `capabilities.events` even though `buildServer` declares it
// (`capabilities.extensions["openai/ui"]` survives fine, since `extensions`
// *is* a real field in the schema). This patches the raw JSON-RPC response
// bytes after the SDK has already produced them, for both the modern
// `server/discover` envelope and the legacy `initialize` fallback. The same
// patch guarantees every OpenAI extension in capabilities.ts is present under
// `extensions` (and, for legacy `initialize`, under `experimental` too).
import { OPENAI_EXTENSIONS } from "./capabilities.js";

function ensureCapabilities(result: Record<string, unknown>, legacy: boolean): boolean {
  let changed = false;

  let capabilities = result.capabilities;
  if (typeof capabilities !== "object" || capabilities === null) {
    capabilities = {};
    result.capabilities = capabilities;
    changed = true;
  }
  const capabilitiesObj = capabilities as Record<string, unknown>;

  if (!("events" in capabilitiesObj)) {
    capabilitiesObj.events = {};
    changed = true;
  }

  let extensions = capabilitiesObj.extensions;
  if (typeof extensions !== "object" || extensions === null) {
    extensions = {};
    capabilitiesObj.extensions = extensions;
    changed = true;
  }
  const extensionsObj = extensions as Record<string, unknown>;

  for (const [id, value] of Object.entries(OPENAI_EXTENSIONS)) {
    if (!(id in extensionsObj)) {
      extensionsObj[id] = value;
      changed = true;
    }
  }

  if (legacy) {
    let experimental = capabilitiesObj.experimental;
    if (typeof experimental !== "object" || experimental === null) {
      experimental = {};
      capabilitiesObj.experimental = experimental;
      changed = true;
    }
    const experimentalObj = experimental as Record<string, unknown>;
    for (const [id, value] of Object.entries(OPENAI_EXTENSIONS)) {
      if (!(id in experimentalObj)) {
        experimentalObj[id] = value;
        changed = true;
      }
    }
  }

  return changed;
}

function methodOf(requestBody: unknown): string | undefined {
  if (requestBody && typeof requestBody === "object" && "method" in requestBody) {
    const method = (requestBody as { method?: unknown }).method;
    return typeof method === "string" ? method : undefined;
  }
  return undefined;
}

/**
 * If `requestBody` was a `server/discover` call, or a legacy `initialize`
 * call, and the JSON response's `result.capabilities` is missing `events`
 * or any OpenAI extension (capabilities.ts), add them and re-serialize. Otherwise return
 * `res` unchanged (and with its body untouched/still readable).
 */
export async function patchDiscover(res: Response, requestBody: unknown): Promise<Response> {
  const method = methodOf(requestBody);
  if (method !== "server/discover" && method !== "initialize") {
    return res;
  }

  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("json")) {
    return res;
  }

  let parsed: unknown;
  try {
    parsed = await res.clone().json();
  } catch {
    return res;
  }

  if (!parsed || typeof parsed !== "object") return res;
  const envelope = parsed as { result?: unknown };
  if (!envelope.result || typeof envelope.result !== "object") return res;

  const changed = ensureCapabilities(envelope.result as Record<string, unknown>, method === "initialize");
  if (!changed) return res;

  const headers = new Headers(res.headers);
  headers.delete("content-length");

  return new Response(JSON.stringify(parsed), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
