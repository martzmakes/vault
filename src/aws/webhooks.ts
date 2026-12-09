// Standard Webhooks delivery: URL safety checks, signed POSTs, verification
// handshake, and event delivery with limited retry.
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Webhook } from "standardwebhooks";
import { subscriptionIdFromSk, type Subscription } from "./subscriptions-store.js";

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WebhookUrlError";
  }
}

export class VerificationCallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerificationCallbackError";
  }
}

const BLOCKED_HOSTNAME_SUFFIXES = [".localhost", ".local", ".internal"];

function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost") return true;
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

function isPrivateIPv4(address: string): boolean {
  const parts = address.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return false;
  const [a, b] = parts;
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 0) return true; // 0.0.0.0/8
  return false;
}

/** Expand any valid textual IPv6 address (including "::" and IPv4-mapped
 * tails) into 8 16-bit groups, or return null if it can't be parsed. */
function expandIPv6(input: string): number[] | null {
  let address = input.replace(/^\[|\]$/g, "").split("%")[0] ?? "";

  const v4Tail = address.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let v4Hextets: [number, number] | null = null;
  if (v4Tail) {
    const octets = v4Tail[2]!.split(".").map(Number);
    if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
    v4Hextets = [(octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!];
    address = v4Tail[1]!.slice(0, -1);
  }

  if (address.includes(":::")) return null;
  const halves = address.split("::");
  if (halves.length > 2) return null;

  const parseGroup = (s: string): number[] | null => {
    if (s === "") return [];
    const groups = s.split(":");
    const nums: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
      nums.push(parseInt(g, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const nums = parseGroup(halves[0]!);
    if (!nums) return null;
    const full = v4Hextets ? [...nums, ...v4Hextets] : nums;
    return full.length === 8 ? full : null;
  }

  const left = parseGroup(halves[0]!);
  const right = parseGroup(halves[1]!);
  if (!left || !right) return null;
  const rightFull = v4Hextets ? [...right, ...v4Hextets] : right;
  const missing = 8 - left.length - rightFull.length;
  if (missing < 0) return null;
  return [...left, ...new Array(missing).fill(0), ...rightFull];
}

function isPrivateIPv6(address: string): boolean {
  const h = expandIPv6(address);
  if (!h) return false;

  // ::1 loopback
  if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true;

  // fc00::/7 unique local
  if ((h[0]! & 0xfe00) === 0xfc00) return true;

  // fe80::/10 link-local
  if ((h[0]! & 0xffc0) === 0xfe80) return true;

  // ::ffff:0:0/96 IPv4-mapped -> check embedded IPv4
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    const v4 = `${h[6]! >> 8}.${h[6]! & 0xff}.${h[7]! >> 8}.${h[7]! & 0xff}`;
    return isPrivateIPv4(v4);
  }

  return false;
}

export type LookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<Array<{ address: string; family: number }>>;

export interface AssertPublicHttpsUrlOptions {
  lookup?: LookupFn;
}

/**
 * Reject anything that isn't a plausibly-public https:// URL: wrong scheme,
 * localhost/.local/.internal hostnames, IP literals (v4 or v6) in
 * loopback/private/link-local/CGNAT/metadata ranges, or a hostname that
 * resolves to one of those addresses.
 */
export async function assertPublicHttpsUrl(url: string, options: AssertPublicHttpsUrlOptions = {}): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new WebhookUrlError(`not a valid URL: ${url}`);
  }

  if (parsed.protocol !== "https:") {
    throw new WebhookUrlError("url must use https");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");

  if (isBlockedHostname(hostname)) {
    throw new WebhookUrlError(`url hostname is not allowed: ${hostname}`);
  }

  const ipVersion = isIP(hostname);
  if (ipVersion === 4) {
    if (isPrivateIPv4(hostname)) throw new WebhookUrlError(`url resolves to a disallowed address: ${hostname}`);
    return;
  }
  if (ipVersion === 6) {
    if (isPrivateIPv6(hostname)) throw new WebhookUrlError(`url resolves to a disallowed address: ${hostname}`);
    return;
  }

  const lookup: LookupFn = options.lookup ?? ((h, opts) => dnsLookup(h, opts));
  const results = await lookup(hostname, { all: true });
  for (const { address, family } of results) {
    if (family === 4 && isPrivateIPv4(address)) {
      throw new WebhookUrlError(`url hostname resolves to a disallowed address: ${address}`);
    }
    if (family === 6 && isPrivateIPv6(address)) {
      throw new WebhookUrlError(`url hostname resolves to a disallowed address: ${address}`);
    }
  }
}

export interface SignedPostResult {
  status: number;
  text: string;
}

const REQUEST_TIMEOUT_MS = 10_000;

/** POST `body` to `url`, signed per the Standard Webhooks spec. */
export async function signedPost(
  url: string,
  secret: string,
  msgId: string,
  body: string,
  extraHeaders: Record<string, string> = {},
): Promise<SignedPostResult> {
  const wh = new Webhook(secret);
  const timestamp = new Date();
  const signature = wh.sign(msgId, timestamp, body);

  const headers: Record<string, string> = {
    "webhook-id": msgId,
    "webhook-timestamp": String(Math.floor(timestamp.getTime() / 1000)),
    "webhook-signature": signature,
    "Content-Type": "application/json",
    ...extraHeaders,
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: controller.signal,
    });
    const text = await res.text();
    // Undici returns type "opaqueredirect" for redirect:"manual" 3xx
    // responses; treat any 3xx as a failure so we never silently follow one.
    const status = res.type === "opaqueredirect" ? 599 : res.status;
    return { status, text };
  } finally {
    clearTimeout(timeoutId);
  }
}

/** Verification handshake required before a subscription is activated. */
export async function verifyCallback(url: string, secret: string, subscriptionId: string): Promise<void> {
  const challenge = randomBytes(32).toString("hex");
  const body = JSON.stringify({ type: "verification", challenge });
  const msgId = randomUUID();

  const { status, text } = await signedPost(url, secret, msgId, body, {
    "X-MCP-Subscription-Id": subscriptionId,
  });

  if (status < 200 || status >= 300) {
    throw new VerificationCallbackError(`verification callback returned status ${status}`);
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    throw new VerificationCallbackError("verification callback returned a non-JSON body");
  }

  const echoed = (parsedBody as { challenge?: unknown } | null)?.challenge;
  if (typeof echoed !== "string") {
    throw new VerificationCallbackError("verification callback body is missing challenge");
  }

  const expected = Buffer.from(challenge, "utf8");
  const actual = Buffer.from(echoed, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new VerificationCallbackError("verification callback echoed a mismatched challenge");
  }
}

export type DeliverResult = "ok" | "gone" | "failed";

export interface DeliverableEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: unknown;
  cursor: null;
}

const RETRY_DELAYS_MS = [1000, 4000];
const MAX_BODY_BYTES = 256 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Deliver one event to one subscription, with limited retry. Never throws. */
export async function deliver(sub: Subscription, event: DeliverableEvent): Promise<DeliverResult> {
  const body = JSON.stringify(event);
  if (Buffer.byteLength(body, "utf8") >= MAX_BODY_BYTES) {
    console.error(`deliver: event ${event.eventId} exceeds 256 KiB, skipping subscription ${sub.sk}`);
    return "failed";
  }

  // Same header the verification handshake carries, so a receiver that
  // registered several subscriptions on one URL can tell which one fired.
  const extraHeaders = { "X-MCP-Subscription-Id": subscriptionIdFromSk(sub.sk) };

  for (let attempt = 0; ; attempt++) {
    try {
      const { status, text } = await signedPost(sub.url, sub.secret, event.eventId, body, extraHeaders);
      if (status >= 200 && status < 300) return "ok";
      if (status === 410 || status === 413) return status === 410 ? "gone" : "failed";
      if (attempt >= RETRY_DELAYS_MS.length) {
        console.error(`deliver: event ${event.eventId} to ${sub.sk} failed with status ${status}: ${text}`);
        return "failed";
      }
    } catch (err) {
      if (attempt >= RETRY_DELAYS_MS.length) {
        console.error(`deliver: event ${event.eventId} to ${sub.sk} failed: ${(err as Error).message}`);
        return "failed";
      }
    }
    await sleep(RETRY_DELAYS_MS[attempt]!);
  }
}
