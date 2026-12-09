// Client ID Metadata Documents (CIMD) — spec section E of the OAuth client
// registration extensions draft. Adapted, with the rest of src/oauth, from
// an OAuth server the author wrote for an earlier project.
//
// When client_id is an https:// URL, resolve the client from a fetched JSON
// document instead of a DCR-registered row. SSRF-guarded: https only, no
// IP-literal or localhost hosts, 3s timeout, 64KB cap, application/json.
// Parsed docs are cached in the OAuth table (CLIENTDOC#<sha256(url)>, 1h TTL)
// so each authorize/token leg doesn't refetch.
import { createHash } from "crypto";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";

// Minimal surface so the real DynamoDBDocumentClient and the test fake both fit.
export interface DocClient {
  send(cmd: unknown): Promise<{ Item?: Record<string, unknown> }>;
}

export interface ClientMetadataDocument {
  client_id: string;
  client_name?: string;
  redirect_uris: string[];
  logo_uri?: string;
}

const CIMD_FETCH_TIMEOUT_MS = 3_000;
const CIMD_MAX_BYTES = 64 * 1024;
const CIMD_CACHE_TTL_SECONDS = 60 * 60; // 1 hour

export function isClientIdMetadataUrl(clientId: string): boolean {
  return /^https:\/\//i.test(clientId);
}

// A single inet_aton-style numeric segment: decimal ("127", "0"), octal
// ("0177" — leading zero), or hex ("0x7f"/"0X7F").
const IPV4_SEGMENT_RE = /^(?:0x[0-9a-fA-F]+|0[0-7]*|[1-9]\d*)$/;

function parseIpv4Segment(segment: string): number | null {
  if (!IPV4_SEGMENT_RE.test(segment)) return null;
  if (/^0x/i.test(segment)) return parseInt(segment, 16);
  if (segment.length > 1 && segment[0] === "0") return parseInt(segment, 8);
  return parseInt(segment, 10);
}

// Detects any host string that Node's DNS resolver (glibc/libuv
// getaddrinfo semantics) would parse as an IPv4 address literal —
// including non-dotted-quad forms like decimal ("2130706433"), hex
// ("0x7f000001"), octal ("0177.0.0.1"), and short forms ("127.1",
// "127.0.1") — not just the canonical 4-part dotted-decimal shape.
function isIpv4Literal(host: string): boolean {
  if (host === "") return false;
  const parts = host.split(".");
  if (parts.length > 4) return false;
  const nums: number[] = [];
  for (const part of parts) {
    const val = parseIpv4Segment(part);
    if (val === null || !Number.isFinite(val) || val < 0) return false;
    nums.push(val);
  }
  for (let i = 0; i < nums.length - 1; i++) {
    if (nums[i] > 255) return false; // every non-final part is a single octet
  }
  const last = nums[nums.length - 1];
  const remainingBits = 32 - 8 * (nums.length - 1);
  const maxLast =
    remainingBits >= 32 ? 0xffffffff : Math.pow(2, remainingBits) - 1;
  if (last > maxLast) return false;
  return true;
}

// SSRF guard: reject non-https, IP-literal (v4 in any encoding, or
// bracketed v6), and localhost-ish hosts before ever issuing a fetch.
function isSsrfSafeCimdUrl(url: URL): boolean {
  if (url.protocol !== "https:") return false;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return false;
  if (host === "0.0.0.0" || host === "::1" || host === "[::1]") return false;
  if (host.startsWith("[")) return false; // any bracketed IPv6 literal
  if (isIpv4Literal(host)) return false; // dotted-quad, decimal, hex, octal, short forms
  return true;
}

export function cimdCacheKey(url: string): string {
  return `CLIENTDOC#${createHash("sha256").update(url).digest("hex")}`;
}

async function getCachedClientDoc(
  ddb: DocClient,
  table: string,
  url: string
): Promise<ClientMetadataDocument | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: table,
      Key: { pk: cimdCacheKey(url), sk: "DOC" },
    })
  );
  return (res.Item?.doc as ClientMetadataDocument) || null;
}

async function putCachedClientDoc(
  ddb: DocClient,
  table: string,
  url: string,
  doc: ClientMetadataDocument
): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + CIMD_CACHE_TTL_SECONDS;
  await ddb.send(
    new PutCommand({
      TableName: table,
      Item: { pk: cimdCacheKey(url), sk: "DOC", doc, ttl },
    })
  );
}

function isValidClientMetadataDocShape(
  clientId: string,
  body: unknown
): body is ClientMetadataDocument {
  if (!body || typeof body !== "object") return false;
  const doc = body as Record<string, unknown>;
  if (doc.client_id !== clientId) return false;
  if (!Array.isArray(doc.redirect_uris)) return false;
  if (!doc.redirect_uris.every((u) => typeof u === "string")) return false;
  return true;
}

// Fetches (or reuses a cached) client metadata document for an https://
// client_id. Returns null on ANY failure (network, timeout, oversized body,
// non-JSON, shape mismatch, client_id mismatch) — callers translate that
// into a standard invalid_client error, no leaking of the specific cause.
export async function resolveClientIdMetadataDocument(
  ddb: DocClient,
  table: string,
  clientId: string
): Promise<ClientMetadataDocument | null> {
  const cached = await getCachedClientDoc(ddb, table, clientId);
  if (cached) return cached;

  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (!isSsrfSafeCimdUrl(url)) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), CIMD_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      signal: controller.signal,
      redirect: "error",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("application/json")) return null;

    // Enforce the 64KB cap while reading, without buffering unbounded input.
    const reader = res.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > CIMD_MAX_BYTES) {
          try {
            await reader.cancel();
          } catch {
            // best-effort cancel
          }
          return null;
        }
        chunks.push(value);
      }
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString(
      "utf-8"
    );

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return null;
    }
    if (!isValidClientMetadataDocShape(clientId, parsed)) return null;

    const doc: ClientMetadataDocument = {
      client_id: parsed.client_id,
      client_name:
        typeof parsed.client_name === "string" ? parsed.client_name : undefined,
      redirect_uris: parsed.redirect_uris,
      logo_uri: typeof parsed.logo_uri === "string" ? parsed.logo_uri : undefined,
    };
    await putCachedClientDoc(ddb, table, clientId, doc);
    return doc;
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
