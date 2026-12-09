// Owner nudge (docs/adr/0013-owner-nudge.md): after the indexer has processed
// a created or updated note that sits in a watched folder and carries a
// watched frontmatter tag, ask an external push relay to wake the owner's app
// so it syncs. The request carries no tenant, path, title or note content:
// its body is the constant NUDGE_BODY.
//
// Off unless NUDGE_CONFIG_PARAM names an SSM SecureString holding
// `{ "url", "token", "tenantId" }`; only that tenant's notes ever nudge.
//
// Rate: at most one relay call per NUDGE_WINDOW_MS per tenant, across all
// indexer containers. The first trigger of a quiet period goes out at once
// (leading edge). Any number of triggers inside the window collapse into one
// follow-up at the window's end (trailing edge), carried by a delayed message
// on the index queue, so a burst is never left without a nudge after its
// last write.
//
// Nothing here may fail or delay a write: the indexer runs after the write
// has returned, every entry point swallows its own errors, and the relay call
// is bounded by RELAY_TIMEOUT_MS.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SendMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { frontmatterTags } from "../core/obsidian.js";

export const NUDGE_WINDOW_MS = 30_000;
export const RELAY_TIMEOUT_MS = 3_000;
/** The whole request body. Constant by design: nothing about the note leaves the vault. */
export const NUDGE_BODY = JSON.stringify({ kind: "sync" });

const DEFAULT_PREFIXES = ["Outbox/", "Reviews/"];
const DEFAULT_TAGS = ["outbox/queued", "review/open"];
const CONFIG_TTL_MS = 5 * 60_000;
const CONFIG_ERROR_TTL_MS = 60_000;

export interface NudgeConfig {
  /** HTTPS endpoint of the relay's nudge route. */
  url: string;
  /** Bearer token the relay expects. */
  token: string;
  /** The only tenant whose notes nudge. */
  tenantId: string;
  /** Vault-relative folder prefixes that are watched. */
  prefixes: string[];
  /** Frontmatter tags (without '#') that mark a note as waiting for the owner. */
  tags: string[];
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  return value.every((v) => typeof v === "string" && v.length > 0) ? (value as string[]) : null;
}

/** Parse the SSM parameter's JSON. Returns null (nudges off) for anything malformed or not https. */
export function parseNudgeConfig(raw: string | undefined): NudgeConfig | null {
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.url !== "string" || typeof v.token !== "string" || typeof v.tenantId !== "string") return null;
  if (v.token.length === 0 || v.tenantId.length === 0) return null;
  let url: URL;
  try {
    url = new URL(v.url);
  } catch {
    return null;
  }
  // The bearer token must never cross the network in clear text.
  if (url.protocol !== "https:") return null;
  const prefixes = v.prefixes === undefined ? DEFAULT_PREFIXES : stringList(v.prefixes);
  const tags = v.tags === undefined ? DEFAULT_TAGS : stringList(v.tags);
  if (!prefixes || !tags) return null;
  return { url: url.toString(), token: v.token, tenantId: v.tenantId, prefixes, tags: tags.map((t) => t.replace(/^#/, "")) };
}

export interface NoteChange {
  path: string;
  kind: "created" | "updated";
  frontmatter: Record<string, unknown>;
}

/**
 * True when this change should wake the owner's app: the configured tenant,
 * a watched folder, and a watched tag in the note's frontmatter. Inline body
 * tags do not count, so a note that merely mentions `#review/open` is silent.
 */
export function shouldNudge(config: NudgeConfig, tenantId: string, change: NoteChange): boolean {
  if (tenantId !== config.tenantId) return false;
  if (!config.prefixes.some((prefix) => change.path.startsWith(prefix))) return false;
  const tags = frontmatterTags(change.frontmatter);
  return config.tags.some((tag) => tags.includes(tag));
}

/** Outcome of asking for the tenant's nudge slot. */
export type NudgeClaim =
  | { kind: "leading" }
  | { kind: "trailing"; delaySeconds: number }
  | { kind: "coalesced" };

export interface NudgeDeps {
  loadConfig(): Promise<NudgeConfig | null>;
  /** Claim the current window, or the single trailing slot of an open window. */
  claim(tenantId: string, nowMs: number): Promise<NudgeClaim>;
  /** Start a fresh window at `nowMs` (the trailing nudge is about to be sent). */
  reopen(tenantId: string, nowMs: number): Promise<void>;
  /** Deliver `onTrailing(tenantId)` after `delaySeconds`. */
  scheduleTrailing(tenantId: string, delaySeconds: number): Promise<void>;
  /** POST to the relay. Rejects on a non-2xx answer, a transport error or the timeout. */
  send(config: NudgeConfig): Promise<void>;
  now(): number;
}

export interface Nudger {
  /** Called by the indexer after a created or updated note has been indexed. Never throws. */
  noteChanged(tenantId: string, change: NoteChange): Promise<void>;
  /** Called when the delayed trailing message arrives. Never throws. */
  onTrailing(tenantId: string): Promise<void>;
}

function reason(err: unknown): string {
  // Error names and relay status codes only: never the URL, the token or a path.
  return err instanceof Error ? err.message : "unknown error";
}

export function createNudger(deps: NudgeDeps): Nudger {
  async function send(config: NudgeConfig, edge: "leading" | "trailing"): Promise<void> {
    try {
      await deps.send(config);
      console.log(`nudge: sent (${edge})`);
    } catch (err) {
      console.error(`nudge: relay call failed (${edge}): ${reason(err)}`);
    }
  }

  return {
    async noteChanged(tenantId, change) {
      try {
        const config = await deps.loadConfig();
        if (!config || !shouldNudge(config, tenantId, change)) return;
        const claim = await deps.claim(tenantId, deps.now());
        if (claim.kind === "leading") {
          await send(config, "leading");
        } else if (claim.kind === "trailing") {
          await deps.scheduleTrailing(tenantId, claim.delaySeconds);
        }
      } catch (err) {
        console.error(`nudge: skipped: ${reason(err)}`);
      }
    },

    async onTrailing(tenantId) {
      try {
        const config = await deps.loadConfig();
        // Switched off, or pointed at another tenant, since the message was queued.
        if (!config || config.tenantId !== tenantId) return;
        await deps.reopen(tenantId, deps.now());
        await send(config, "trailing");
      } catch (err) {
        console.error(`nudge: trailing skipped: ${reason(err)}`);
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Trailing message on the index queue
// ---------------------------------------------------------------------------

/** Body of the delayed index-queue message that carries a trailing nudge. */
export function trailingMessageBody(tenantId: string): string {
  return JSON.stringify({ nudge: { tenantId } });
}

/** The tenant of a trailing-nudge message body, or null when the parsed body is something else. */
export function trailingTenant(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const nudge = (body as { nudge?: unknown }).nudge;
  if (typeof nudge !== "object" || nudge === null) return null;
  const tenantId = (nudge as { tenantId?: unknown }).tenantId;
  return typeof tenantId === "string" && tenantId.length > 0 ? tenantId : null;
}

// ---------------------------------------------------------------------------
// Real dependencies
// ---------------------------------------------------------------------------

/** POST the constant body with the bearer token; redirects are refused so the token cannot be forwarded. */
export async function postNudge(config: NudgeConfig, fetchImpl: typeof fetch = fetch): Promise<void> {
  const res = await fetchImpl(config.url, {
    method: "POST",
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    body: NUDGE_BODY,
    redirect: "error",
    signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`relay answered ${res.status}`);
}

const THROTTLE_SK = "NUDGE";
const THROTTLE_TTL_SECONDS = 24 * 60 * 60;

function isConditionalCheckFailed(err: unknown): boolean {
  return err instanceof Error && err.name === "ConditionalCheckFailedException";
}

/**
 * The per-tenant window, one item in the subscriptions table
 * (`TENANT#<id>` / `NUDGE`; subscription rows are `SUB#...`, so listings never
 * see it). Conditional updates make the claim atomic across containers.
 */
export class NudgeThrottle {
  constructor(
    private readonly tableName: string,
    private readonly client: DynamoDBDocumentClient,
  ) {}

  private key(tenantId: string): { pk: string; sk: string } {
    return { pk: `TENANT#${tenantId}`, sk: THROTTLE_SK };
  }

  async reopen(tenantId: string, nowMs: number, condition?: string): Promise<void> {
    await this.client.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: this.key(tenantId),
        UpdateExpression: "SET windowEnd = :end, trailing = :f, #ttl = :ttl",
        ...(condition ? { ConditionExpression: condition } : {}),
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: {
          ":end": nowMs + NUDGE_WINDOW_MS,
          ":f": false,
          ":ttl": Math.floor(nowMs / 1000) + THROTTLE_TTL_SECONDS,
          ...(condition ? { ":now": nowMs } : {}),
        },
      }),
    );
  }

  async claim(tenantId: string, nowMs: number): Promise<NudgeClaim> {
    // Two passes: the item can change between the two attempts (a trailing
    // nudge firing in another container reopens the window), in which case
    // the second pass takes the new window's trailing slot.
    for (let pass = 0; pass < 2; pass++) {
      try {
        await this.reopen(tenantId, nowMs, "attribute_not_exists(windowEnd) OR windowEnd <= :now");
        return { kind: "leading" };
      } catch (err) {
        if (!isConditionalCheckFailed(err)) throw err;
      }
      try {
        const res = await this.client.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: this.key(tenantId),
            UpdateExpression: "SET trailing = :t",
            ConditionExpression: "windowEnd > :now AND trailing = :f",
            ExpressionAttributeValues: { ":t": true, ":f": false, ":now": nowMs },
            ReturnValues: "ALL_NEW",
          }),
        );
        const windowEnd = Number(res.Attributes?.windowEnd ?? nowMs + NUDGE_WINDOW_MS);
        const delaySeconds = Math.min(NUDGE_WINDOW_MS / 1000, Math.max(1, Math.ceil((windowEnd - nowMs) / 1000)));
        return { kind: "trailing", delaySeconds };
      } catch (err) {
        if (!isConditionalCheckFailed(err)) throw err;
      }
    }
    return { kind: "coalesced" };
  }
}

/** The no-op used when the nudge is not configured. */
export const disabledNudger: Nudger = { noteChanged: async () => {}, onTrailing: async () => {} };

let cachedDefault: Nudger | undefined;

/**
 * The process-wide nudger built from the environment. Without
 * NUDGE_CONFIG_PARAM it is a no-op that creates no clients and makes no calls.
 */
export function defaultNudger(): Nudger {
  cachedDefault ??= buildNudger(process.env);
  return cachedDefault;
}

/** Exported for tests; use defaultNudger(). */
export function buildNudger(env: NodeJS.ProcessEnv): Nudger {
  const paramName = env.NUDGE_CONFIG_PARAM;
  const queueUrl = env.INDEX_QUEUE_URL;
  const tableName = env.SUBSCRIPTIONS_TABLE;
  if (!paramName || !queueUrl || !tableName) return disabledNudger;

  const ssm = new SSMClient({});
  const sqs = new SQSClient({});
  const throttle = new NudgeThrottle(tableName, DynamoDBDocumentClient.from(new DynamoDBClient({})));
  let cachedConfig: { config: NudgeConfig | null; until: number } | undefined;

  return createNudger({
    now: () => Date.now(),
    async loadConfig() {
      const now = Date.now();
      if (cachedConfig && now < cachedConfig.until) return cachedConfig.config;
      try {
        const res = await ssm.send(new GetParameterCommand({ Name: paramName, WithDecryption: true }));
        const config = parseNudgeConfig(res.Parameter?.Value);
        if (!config) console.error("nudge: the configuration parameter is not usable; nudges are off");
        cachedConfig = { config, until: now + (config ? CONFIG_TTL_MS : CONFIG_ERROR_TTL_MS) };
      } catch (err) {
        console.error(`nudge: could not read the configuration parameter: ${err instanceof Error ? err.name : "unknown"}`);
        cachedConfig = { config: null, until: now + CONFIG_ERROR_TTL_MS };
      }
      return cachedConfig.config;
    },
    claim: (tenantId, nowMs) => throttle.claim(tenantId, nowMs),
    reopen: (tenantId, nowMs) => throttle.reopen(tenantId, nowMs),
    async scheduleTrailing(tenantId, delaySeconds) {
      await sqs.send(
        new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: trailingMessageBody(tenantId), DelaySeconds: delaySeconds }),
      );
    },
    send: (config) => postNudge(config),
  });
}
