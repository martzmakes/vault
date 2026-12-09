// MCP events extension: events/list, events/subscribe, events/unsubscribe,
// and the publish-side fan-out used by the indexer.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AuthContext, NoteChangedPayload } from "../core/types.js";
import {
  refreshBeforeIso,
  subscriptionIdFromSk,
  subscriptionKey,
  subscriptionSk,
  tenantPk,
  ttlEpochSeconds,
  SubscriptionsStore,
  type Subscription,
} from "../aws/subscriptions-store.js";
import { assertPublicHttpsUrl, deliver, verifyCallback } from "../aws/webhooks.js";

export interface JsonRpcRequest {
  id: string | number | null;
  method: string;
  params?: unknown;
}

export type JsonRpcResponse =
  | { jsonrpc: "2.0"; id: string | number | null; result: unknown }
  | { jsonrpc: "2.0"; id: string | number | null; error: { code: number; message: string } };

const NOTE_CHANGED_EVENT_NAME = "note.changed";

const NOTE_CHANGED_EVENT = {
  name: NOTE_CHANGED_EVENT_NAME,
  description: "Fires when a note is created, updated, or deleted in the vault.",
  delivery: ["webhook"],
  inputSchema: {
    type: "object",
    properties: {
      path_prefix: { type: "string", description: "Only notify for paths starting with this prefix." },
      tag: { type: "string", description: "Only notify for notes carrying this tag (with or without '#')." },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: {
      path: { type: "string" },
      kind: { type: "string", enum: ["created", "updated", "deleted"] },
      title: { type: "string" },
      tags: { type: "array", items: { type: "string" } },
      summary: { type: "string" },
    },
    required: ["path", "kind"],
    additionalProperties: false,
  },
} as const;

const eventArgumentsSchema = z
  .object({
    path_prefix: z.string().optional(),
    tag: z.string().optional(),
  })
  .strict();

const subscribeParamsSchema = z.object({
  name: z.literal(NOTE_CHANGED_EVENT_NAME),
  arguments: eventArgumentsSchema.optional().default({}),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string(),
    secret: z.string(),
  }),
  cursor: z.union([z.string(), z.null()]).optional(),
});

const unsubscribeParamsSchema = z.object({
  name: z.literal(NOTE_CHANGED_EVENT_NAME),
  arguments: eventArgumentsSchema.optional().default({}),
  delivery: z.object({
    mode: z.literal("webhook"),
    url: z.string(),
  }),
});

function errorResponse(id: JsonRpcRequest["id"], code: number, message: string): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function resultResponse(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

/**
 * Validate `whsec_<base64>` and return the decoded key bytes, or null if the
 * secret is malformed or decodes to a length outside 24-64 bytes.
 */
function decodeWebhookSecret(secret: string): Buffer | null {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return null;
  const decoded = Buffer.from(secret.slice("whsec_".length), "base64");
  if (decoded.length < 24 || decoded.length > 64) return null;
  return decoded;
}

export async function handleEventsMethod(ctx: AuthContext, rpc: JsonRpcRequest): Promise<JsonRpcResponse> {
  switch (rpc.method) {
    case "events/list":
      return resultResponse(rpc.id, { events: [NOTE_CHANGED_EVENT] });
    case "events/subscribe":
      return handleSubscribe(ctx, rpc);
    case "events/unsubscribe":
      return handleUnsubscribe(ctx, rpc);
    default:
      return errorResponse(rpc.id, -32601, `unknown events method: ${rpc.method}`);
  }
}

async function handleSubscribe(ctx: AuthContext, rpc: JsonRpcRequest): Promise<JsonRpcResponse> {
  const parsed = subscribeParamsSchema.safeParse(rpc.params);
  if (!parsed.success) {
    return errorResponse(rpc.id, -32602, `invalid events/subscribe params: ${parsed.error.message}`);
  }
  const { arguments: args, delivery } = parsed.data;

  if (!decodeWebhookSecret(delivery.secret)) {
    return errorResponse(
      rpc.id,
      -32602,
      "delivery.secret must be whsec_<base64> decoding to between 24 and 64 bytes",
    );
  }

  try {
    await assertPublicHttpsUrl(delivery.url);
  } catch (err) {
    return errorResponse(rpc.id, -32602, `delivery.url is not allowed: ${(err as Error).message}`);
  }

  const store = new SubscriptionsStore();
  const key = subscriptionKey(NOTE_CHANGED_EVENT_NAME, args, delivery.url);
  const existing = await store.findByKey(ctx.tenantId, key);
  const id = existing ? subscriptionIdFromSk(existing.sk) : randomUUID();

  try {
    await verifyCallback(delivery.url, delivery.secret, id);
  } catch (err) {
    return errorResponse(rpc.id, -32602, `webhook verification failed: ${(err as Error).message}`);
  }

  const now = new Date();
  const refreshBefore = refreshBeforeIso(now);
  const sub: Subscription = {
    pk: tenantPk(ctx.tenantId),
    sk: subscriptionSk(id),
    key,
    name: NOTE_CHANGED_EVENT_NAME,
    arguments: args,
    url: delivery.url,
    secret: delivery.secret,
    refreshBefore,
    createdAt: existing?.createdAt ?? now.toISOString(),
    ttl: ttlEpochSeconds(now),
  };
  await store.put(sub);

  return resultResponse(rpc.id, { id, refreshBefore, cursor: null, truncated: false });
}

async function handleUnsubscribe(ctx: AuthContext, rpc: JsonRpcRequest): Promise<JsonRpcResponse> {
  const parsed = unsubscribeParamsSchema.safeParse(rpc.params);
  if (!parsed.success) {
    return errorResponse(rpc.id, -32602, `invalid events/unsubscribe params: ${parsed.error.message}`);
  }
  const { arguments: args, delivery } = parsed.data;

  const store = new SubscriptionsStore();
  const key = subscriptionKey(NOTE_CHANGED_EVENT_NAME, args, delivery.url);
  const existing = await store.findByKey(ctx.tenantId, key);
  if (existing) {
    await store.delete(ctx.tenantId, subscriptionIdFromSk(existing.sk));
  }

  // Idempotent: unsubscribing an unknown subscription is not an error.
  return resultResponse(rpc.id, {});
}

function matchesFilter(sub: Subscription, payload: NoteChangedPayload): boolean {
  const args = (sub.arguments ?? {}) as { path_prefix?: string; tag?: string };

  if (args.path_prefix && !payload.path.startsWith(args.path_prefix)) {
    return false;
  }

  if (args.tag) {
    const wanted = args.tag.replace(/^#/, "");
    const tags = (payload.tags ?? []).map((t) => t.replace(/^#/, ""));
    if (!tags.includes(wanted)) return false;
  }

  return true;
}

/** Called by the indexer whenever a note changes; fans out to matching subscriptions. */
export async function publishNoteChanged(tenantId: string, payload: NoteChangedPayload): Promise<void> {
  const store = new SubscriptionsStore();
  let subs: Subscription[];
  try {
    subs = await store.listByTenant(tenantId);
  } catch (err) {
    console.error(`publishNoteChanged: failed to list subscriptions for ${tenantId}: ${(err as Error).message}`);
    return;
  }

  const matches = subs.filter((sub) => sub.name === NOTE_CHANGED_EVENT_NAME && matchesFilter(sub, payload));

  await Promise.all(
    matches.map(async (sub) => {
      try {
        await deliver(sub, {
          eventId: randomUUID(),
          name: NOTE_CHANGED_EVENT_NAME,
          timestamp: new Date().toISOString(),
          data: payload,
          cursor: null,
        });
      } catch (err) {
        // deliver() already swallows its own failures; this is a last-resort
        // guard so a bad subscription never breaks the indexer.
        console.error(`publishNoteChanged: delivery to ${sub.sk} failed: ${(err as Error).message}`);
      }
    }),
  );
}
