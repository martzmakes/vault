#!/usr/bin/env node
// Live verification of the MCP events extension (events/list, subscribe,
// unsubscribe, and signed `note.changed` webhook delivery) against a
// deployed Vault server, using the receiver from
// lib/events-probe-stack.ts as the subscription callback.
//
// Reads MCP_URL and TOKEN from the environment (same as scripts/e2e.ts),
// looks up the probe stack's outputs with CloudFormation, and reads the
// deliveries the receiver recorded straight out of its DynamoDB table.
// Every recorded request is signature-checked here with the subscription
// secret, which only this process and the MCP server ever see.
//
// Usage:
//   npm run deploy:probe
//   TOKEN=$(npm run -s mint -- --email owner@example.com) \
//     npm run e2e:events
//   npm run destroy:probe

import { randomBytes } from "node:crypto";
import { CloudFormationClient, DescribeStacksCommand } from "@aws-sdk/client-cloudformation";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, QueryCommand } from "@aws-sdk/lib-dynamodb";
import { Webhook } from "standardwebhooks";

const PROTOCOL_VERSION = "2026-07-28";
const PROBE_STACK_NAME = process.env.PROBE_STACK_NAME ?? "ObsidianMcpEventsProbeStack";
const PROBE_PREFIX = "Probe/";
const EVENT_NAME = "note.changed";
const DELIVERY_TIMEOUT_MS = 90_000;
const SILENCE_WINDOW_MS = 45_000;
const POLL_MS = 2_000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

// MCP_URL overrides the endpoint; by default it is the deployment's own, from
// PUBLIC_HOST in .env.
const MCP_URL = process.env.MCP_URL || (process.env.PUBLIC_HOST ? `https://${process.env.PUBLIC_HOST}/mcp` : undefined);
const TOKEN = process.env.TOKEN;

if (!MCP_URL) {
  console.error("Missing required env var: MCP_URL (or PUBLIC_HOST, from .env)");
  process.exit(1);
}
if (!TOKEN) {
  console.error("Missing required env var: TOKEN");
  process.exit(1);
}


// ---- MCP client (mirrors scripts/e2e.ts) ----

let nextId = 1;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

async function rpc(method: string, params: Record<string, unknown> = {}, toolName = ""): Promise<JsonRpcResponse> {
  const body = {
    jsonrpc: "2.0",
    id: nextId++,
    method,
    params: {
      ...params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  };
  const res = await fetch(MCP_URL!, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      Authorization: `Bearer ${TOKEN}`,
      "MCP-Protocol-Version": PROTOCOL_VERSION,
      "Mcp-Method": method,
      "Mcp-Name": toolName,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  try {
    return JSON.parse(text) as JsonRpcResponse;
  } catch {
    throw new Error(`Non-JSON response (HTTP ${res.status}) from ${method}: ${text.slice(0, 500)}`);
  }
}

async function callTool(name: string, args: Record<string, unknown> = {}) {
  return rpc("tools/call", { name, arguments: args }, name);
}

function toolErrorText(res: JsonRpcResponse): string {
  return (res.result?.content ?? []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).join(" ");
}

function assertToolOk(res: JsonRpcResponse, what: string) {
  assert(!res.error, `${what} returned a JSON-RPC error: ${JSON.stringify(res.error)}`);
  assert(res.result?.isError !== true, `${what} returned a tool error: ${toolErrorText(res)}`);
}

// ---- probe receiver ----

interface Received {
  sk: string;
  receivedAt: string;
  headers: Record<string, string>;
  body: string;
}

interface Probe {
  receiverUrl: string;
  tableName: string;
}

async function loadProbe(): Promise<Probe> {
  const cfn = new CloudFormationClient({});
  const res = await cfn.send(new DescribeStacksCommand({ StackName: PROBE_STACK_NAME }));
  const outputs = res.Stacks?.[0]?.Outputs ?? [];
  const get = (key: string) => outputs.find((o) => o.OutputKey === key)?.OutputValue;
  const receiverUrl = get("ReceiverUrl");
  const tableName = get("ProbeTableName");
  if (!receiverUrl || !tableName) {
    throw new Error(`stack ${PROBE_STACK_NAME} is missing ReceiverUrl/ProbeTableName outputs; run npm run deploy:probe`);
  }
  return { receiverUrl, tableName };
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));

async function receivedSince(tableName: string, sinceIso: string): Promise<Received[]> {
  const items: Received[] = [];
  let exclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const res = await ddb.send(
      new QueryCommand({
        TableName: tableName,
        KeyConditionExpression: "pk = :pk AND sk > :since",
        ExpressionAttributeValues: { ":pk": "RECV", ":since": sinceIso },
        ExclusiveStartKey: exclusiveStartKey,
      }),
    );
    items.push(...((res.Items as Received[] | undefined) ?? []));
    exclusiveStartKey = res.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (exclusiveStartKey);
  return items;
}

function parsedBody(r: Received): any {
  try {
    return JSON.parse(r.body);
  } catch {
    return undefined;
  }
}

async function waitForReceived(
  tableName: string,
  sinceIso: string,
  predicate: (r: Received) => boolean,
  label: string,
  timeoutMs = DELIVERY_TIMEOUT_MS,
): Promise<Received> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = (await receivedSince(tableName, sinceIso)).find(predicate);
    if (match) return match;
    if (Date.now() > deadline) throw new Error(`no ${label} reached the receiver within ${timeoutMs / 1000}s`);
    await sleep(POLL_MS);
  }
}

function assertSigned(r: Received, secret: string, what: string) {
  try {
    new Webhook(secret).verify(r.body, r.headers);
  } catch (err) {
    throw new Error(`${what} failed Standard Webhooks signature verification: ${(err as Error).message}`);
  }
}

function assertFromSubscription(r: Received, id: string | undefined, what: string) {
  const got = r.headers["x-mcp-subscription-id"];
  assert(got === id, `${what} X-MCP-Subscription-Id is ${JSON.stringify(got)}, expected ${id}`);
}

function isDeliveryFor(path: string, kind: string) {
  return (r: Received) => {
    const b = parsedBody(r);
    return b?.name === EVENT_NAME && b?.data?.path === path && b?.data?.kind === kind;
  };
}

function newSecret(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

// ---- harness ----

let passCount = 0;
let failCount = 0;

async function check(label: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    console.log(`[PASS] ${label}`);
    passCount++;
  } catch (err) {
    console.log(`[FAIL] ${label}`);
    console.log(`       ${err instanceof Error ? err.message : String(err)}`);
    failCount++;
  }
}

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nowIso() {
  return new Date().toISOString();
}

async function main() {
  const probe = await loadProbe();
  console.log(`receiver: ${probe.receiverUrl}`);

  const secret = newSecret();
  const runId = Date.now().toString(36);
  const probePath = `${PROBE_PREFIX}events-e2e-${runId}.md`;
  const silentPath = `${PROBE_PREFIX}events-e2e-${runId}-after-unsubscribe.md`;
  const prefixArgs = { path_prefix: PROBE_PREFIX };
  const tagArgs = { path_prefix: PROBE_PREFIX, tag: "never-used-tag" };
  const webhook = { mode: "webhook", url: probe.receiverUrl };

  let subscriptionId: string | undefined;

  try {
    await check("1. events/list advertises note.changed with webhook delivery", async () => {
      const res = await rpc("events/list", {});
      assert(!res.error, `events/list returned an error: ${JSON.stringify(res.error)}`);
      const ev = (res.result?.events ?? []).find((e: any) => e.name === EVENT_NAME);
      assert(ev, "note.changed is not listed");
      assert(Array.isArray(ev.delivery) && ev.delivery.includes("webhook"), "note.changed does not offer webhook delivery");
      assert(ev.inputSchema?.properties?.path_prefix && ev.inputSchema?.properties?.tag, "inputSchema lacks path_prefix/tag");
    });

    await check("2. events/subscribe rejects a malformed secret", async () => {
      const res = await rpc("events/subscribe", {
        name: EVENT_NAME,
        arguments: prefixArgs,
        delivery: { ...webhook, secret: "not-a-whsec" },
      });
      assert(res.error?.code === -32602, `expected -32602, got ${JSON.stringify(res.error ?? res.result)}`);
    });

    await check("3. events/subscribe rejects a non-https callback", async () => {
      const res = await rpc("events/subscribe", {
        name: EVENT_NAME,
        arguments: prefixArgs,
        delivery: { mode: "webhook", url: probe.receiverUrl.replace(/^https:/, "http:"), secret },
      });
      assert(res.error?.code === -32602, `expected -32602, got ${JSON.stringify(res.error ?? res.result)}`);
      assert(/not allowed/.test(res.error!.message), `unexpected message: ${res.error!.message}`);
    });

    await check("4. events/subscribe verifies the callback with a signed challenge and returns an id", async () => {
      const since = nowIso();
      const res = await rpc("events/subscribe", { name: EVENT_NAME, arguments: prefixArgs, delivery: { ...webhook, secret } });
      assert(!res.error, `events/subscribe returned an error: ${JSON.stringify(res.error)}`);
      const { id, refreshBefore, cursor, truncated } = res.result ?? {};
      assert(typeof id === "string" && /^[0-9a-f-]{36}$/.test(id), `id is not a UUID: ${JSON.stringify(id)}`);
      subscriptionId = id;
      const refreshIn = new Date(refreshBefore).getTime() - Date.now();
      assert(Math.abs(refreshIn - SEVEN_DAYS_MS) < 60 * 60 * 1000, `refreshBefore is not ~7 days out: ${refreshBefore}`);
      assert(cursor === null && truncated === false, `unexpected cursor/truncated: ${JSON.stringify({ cursor, truncated })}`);

      const verification = await waitForReceived(
        probe.tableName,
        since,
        (r) => parsedBody(r)?.type === "verification" && r.headers["x-mcp-subscription-id"] === id,
        "verification request",
        15_000,
      );
      assert(typeof parsedBody(verification).challenge === "string", "verification request has no challenge");
      assertSigned(verification, secret, "verification request");
    });

    await check("5. subscribing again with the same arguments and URL returns the same id", async () => {
      const res = await rpc("events/subscribe", { name: EVENT_NAME, arguments: prefixArgs, delivery: { ...webhook, secret } });
      assert(!res.error, `events/subscribe returned an error: ${JSON.stringify(res.error)}`);
      assert(res.result?.id === subscriptionId, `expected ${subscriptionId}, got ${res.result?.id}`);
    });

    await check("6. a second subscription with a tag filter is accepted (used to prove filtering below)", async () => {
      const res = await rpc("events/subscribe", { name: EVENT_NAME, arguments: tagArgs, delivery: { ...webhook, secret } });
      assert(!res.error, `events/subscribe returned an error: ${JSON.stringify(res.error)}`);
      assert(res.result?.id && res.result.id !== subscriptionId, "tag-filtered subscription did not get its own id");
    });

    await check("7. write_note (create) delivers one signed note.changed/created, not two", async () => {
      const since = nowIso();
      const write = await callTool("write_note", {
        path: probePath,
        content: `---\ntitle: Events probe ${runId}\ntags: [probe]\n---\n\n# Events probe ${runId}\n\nWritten by scripts/e2e-events.ts.\n`,
      });
      assertToolOk(write, "write_note");

      const delivery = await waitForReceived(probe.tableName, since, isDeliveryFor(probePath, "created"), "created delivery");
      assertSigned(delivery, secret, "created delivery");
      assertFromSubscription(delivery, subscriptionId, "created delivery");
      const body = parsedBody(delivery);
      assert(body.eventId === delivery.headers["webhook-id"], "webhook-id header does not match body.eventId");
      assert(typeof body.timestamp === "string" && body.cursor === null, "delivery envelope is missing timestamp/cursor");
      assert(body.data.title === `Events probe ${runId}`, `unexpected title: ${body.data.title}`);
      assert(Array.isArray(body.data.tags) && body.data.tags.includes("probe"), `tags missing 'probe': ${JSON.stringify(body.data.tags)}`);

      // The tag-filtered subscription must stay silent: give the fan-out a
      // moment, then count created deliveries for this path.
      await sleep(5_000);
      const created = (await receivedSince(probe.tableName, since)).filter(isDeliveryFor(probePath, "created"));
      assert(created.length === 1, `expected exactly 1 created delivery, got ${created.length}`);
    });

    await check("8. write_note (update) delivers note.changed/updated", async () => {
      const since = nowIso();
      const update = await callTool("write_note", {
        path: probePath,
        content: `---\ntitle: Events probe ${runId}\ntags: [probe]\n---\n\n# Events probe ${runId}\n\nUpdated by scripts/e2e-events.ts.\n`,
      });
      assertToolOk(update, "write_note (update)");
      const delivery = await waitForReceived(probe.tableName, since, isDeliveryFor(probePath, "updated"), "updated delivery");
      assertSigned(delivery, secret, "updated delivery");
      assertFromSubscription(delivery, subscriptionId, "updated delivery");
    });

    await check("9. delete_note delivers note.changed/deleted", async () => {
      const since = nowIso();
      const del = await callTool("delete_note", { path: probePath });
      assertToolOk(del, "delete_note");
      const delivery = await waitForReceived(probe.tableName, since, isDeliveryFor(probePath, "deleted"), "deleted delivery");
      assertSigned(delivery, secret, "deleted delivery");
      assertFromSubscription(delivery, subscriptionId, "deleted delivery");
    });

    await check("10. events/unsubscribe stops delivery (no webhook within 45s of a later write)", async () => {
      const un = await rpc("events/unsubscribe", { name: EVENT_NAME, arguments: prefixArgs, delivery: webhook });
      assert(!un.error && JSON.stringify(un.result) === "{}", `unexpected unsubscribe result: ${JSON.stringify(un.error ?? un.result)}`);
      const unTag = await rpc("events/unsubscribe", { name: EVENT_NAME, arguments: tagArgs, delivery: webhook });
      assert(!unTag.error, `tag unsubscribe returned an error: ${JSON.stringify(unTag.error)}`);

      const since = nowIso();
      const write = await callTool("write_note", { path: silentPath, content: `# Silent ${runId}\n\nShould not be delivered.\n` });
      assertToolOk(write, "write_note (after unsubscribe)");
      await sleep(SILENCE_WINDOW_MS);
      const leaked = (await receivedSince(probe.tableName, since)).filter((r) => parsedBody(r)?.data?.path === silentPath);
      assert(leaked.length === 0, `received ${leaked.length} deliveries after unsubscribe`);
    });

    await check("11. unsubscribing an unknown subscription is idempotent", async () => {
      const res = await rpc("events/unsubscribe", { name: EVENT_NAME, arguments: prefixArgs, delivery: webhook });
      assert(!res.error && JSON.stringify(res.result) === "{}", `unexpected result: ${JSON.stringify(res.error ?? res.result)}`);
    });
  } finally {
    // Leave the vault and the subscriptions table as we found them, even
    // after a failure.
    for (const path of [probePath, silentPath]) {
      await callTool("delete_note", { path }).catch(() => undefined);
    }
    for (const args of [prefixArgs, tagArgs]) {
      await rpc("events/unsubscribe", { name: EVENT_NAME, arguments: args, delivery: webhook }).catch(() => undefined);
    }
  }

  console.log(`\n${passCount} passed, ${failCount} failed.`);
  if (failCount > 0) process.exit(1);
}

main().catch((err) => {
  console.error(`e2e-events failed to run: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
