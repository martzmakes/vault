import { beforeEach, describe, expect, it, vi } from "vitest";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, UpdateCommand, type UpdateCommandInput } from "@aws-sdk/lib-dynamodb";
import { mockClient } from "aws-sdk-client-mock";
import {
  NUDGE_BODY,
  NUDGE_WINDOW_MS,
  NudgeThrottle,
  buildNudger,
  createNudger,
  disabledNudger,
  parseNudgeConfig,
  postNudge,
  shouldNudge,
  trailingMessageBody,
  trailingTenant,
  type NoteChange,
  type NudgeConfig,
  type NudgeDeps,
} from "../../src/indexer/nudge.js";

const CONFIG: NudgeConfig = {
  url: "https://relay.example/nudge",
  token: "test-token",
  tenantId: "tenant-1",
  prefixes: ["Outbox/", "Reviews/"],
  tags: ["outbox/queued", "review/open"],
};

function change(path: string, tags: unknown, kind: "created" | "updated" = "created"): NoteChange {
  return { path, kind, frontmatter: tags === undefined ? {} : { tags } };
}

// ---------------------------------------------------------------------------
// A DynamoDB stand-in that evaluates the two conditional updates NudgeThrottle
// issues, so the real class is exercised against real window semantics.
// ---------------------------------------------------------------------------

const ddb = mockClient(DynamoDBDocumentClient);
let items: Map<string, Record<string, unknown>>;

function conditionalCheckFailed(): Error {
  const err = new Error("The conditional request failed");
  err.name = "ConditionalCheckFailedException";
  return err;
}

function installFakeTable(): void {
  items = new Map();
  ddb.reset();
  ddb.on(UpdateCommand).callsFake((input: UpdateCommandInput) => {
    const key = `${String(input.Key?.pk)}|${String(input.Key?.sk)}`;
    const item = items.get(key);
    const v = input.ExpressionAttributeValues ?? {};
    const now = v[":now"] as number;
    switch (input.ConditionExpression) {
      case undefined:
        break;
      case "attribute_not_exists(windowEnd) OR windowEnd <= :now":
        if (item && (item.windowEnd as number) > now) throw conditionalCheckFailed();
        break;
      case "windowEnd > :now AND trailing = :f":
        if (!item || !((item.windowEnd as number) > now) || item.trailing !== false) throw conditionalCheckFailed();
        break;
      default:
        throw new Error(`unexpected condition: ${input.ConditionExpression}`);
    }
    const next = { ...(item ?? {}) };
    if (input.UpdateExpression === "SET trailing = :t") {
      next.trailing = v[":t"];
    } else {
      next.windowEnd = v[":end"];
      next.trailing = v[":f"];
      next.ttl = v[":ttl"];
    }
    items.set(key, next);
    return { Attributes: next };
  });
}

interface Harness {
  deps: NudgeDeps;
  sends: number[];
  scheduled: Array<{ tenantId: string; delaySeconds: number; at: number }>;
  clock: { now: number };
  failSend: { value: boolean };
}

function harness(config: NudgeConfig | null = CONFIG): Harness {
  const throttle = new NudgeThrottle("TableTest", DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })));
  const clock = { now: 1_000_000 };
  const sends: number[] = [];
  const scheduled: Harness["scheduled"] = [];
  const failSend = { value: false };
  const deps: NudgeDeps = {
    loadConfig: async () => config,
    claim: (tenantId, nowMs) => throttle.claim(tenantId, nowMs),
    reopen: (tenantId, nowMs) => throttle.reopen(tenantId, nowMs),
    scheduleTrailing: async (tenantId, delaySeconds) => {
      scheduled.push({ tenantId, delaySeconds, at: clock.now });
    },
    send: async () => {
      sends.push(clock.now);
      if (failSend.value) throw new Error("relay answered 502");
    },
    now: () => clock.now,
  };
  return { deps, sends, scheduled, clock, failSend };
}

beforeEach(() => {
  installFakeTable();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("parseNudgeConfig", () => {
  it("accepts url, token and tenantId and fills the default folders and tags", () => {
    expect(parseNudgeConfig(JSON.stringify({ url: "https://relay.example/nudge", token: "t", tenantId: "tenant-1" }))).toEqual({
      url: "https://relay.example/nudge",
      token: "t",
      tenantId: "tenant-1",
      prefixes: ["Outbox/", "Reviews/"],
      tags: ["outbox/queued", "review/open"],
    });
  });

  it("accepts overridden folders and tags, stripping a leading '#'", () => {
    const config = parseNudgeConfig(
      JSON.stringify({ url: "https://relay.example/n", token: "t", tenantId: "x", prefixes: ["Inbox/"], tags: ["#todo/me"] }),
    );
    expect(config?.prefixes).toEqual(["Inbox/"]);
    expect(config?.tags).toEqual(["todo/me"]);
  });

  it.each([
    ["nothing", undefined],
    ["an empty string", ""],
    ["invalid JSON", "{not json"],
    ["a non-object", '"https://relay.example"'],
    ["a missing token", JSON.stringify({ url: "https://relay.example/n", tenantId: "x" })],
    ["an empty token", JSON.stringify({ url: "https://relay.example/n", token: "", tenantId: "x" })],
    ["a missing tenant", JSON.stringify({ url: "https://relay.example/n", token: "t" })],
    ["a clear-text http url", JSON.stringify({ url: "http://relay.example/n", token: "t", tenantId: "x" })],
    ["an unparsable url", JSON.stringify({ url: "relay", token: "t", tenantId: "x" })],
    ["an empty prefix list", JSON.stringify({ url: "https://relay.example/n", token: "t", tenantId: "x", prefixes: [] })],
    ["a non-string tag", JSON.stringify({ url: "https://relay.example/n", token: "t", tenantId: "x", tags: [1] })],
  ])("turns the feature off for %s", (_label, raw) => {
    expect(parseNudgeConfig(raw)).toBeNull();
  });
});

describe("shouldNudge", () => {
  it("fires for a watched folder carrying a watched frontmatter tag", () => {
    expect(shouldNudge(CONFIG, "tenant-1", change("Outbox/2026-01-01 hello.md", ["outbox/queued"]))).toBe(true);
    expect(shouldNudge(CONFIG, "tenant-1", change("Reviews/deep/question.md", ["x", "review/open"], "updated"))).toBe(true);
  });

  it("reads a comma-separated tag string and a '#'-prefixed tag", () => {
    expect(shouldNudge(CONFIG, "tenant-1", change("Reviews/q.md", "review/open, other"))).toBe(true);
    expect(shouldNudge(CONFIG, "tenant-1", change("Outbox/m.md", ["#outbox/queued"]))).toBe(true);
  });

  it("stays silent outside the watched folders", () => {
    expect(shouldNudge(CONFIG, "tenant-1", change("Projects/note.md", ["outbox/queued"]))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("Archive/Outbox/note.md", ["outbox/queued"]))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("Outbox.md", ["outbox/queued"]))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("outbox/note.md", ["outbox/queued"]))).toBe(false);
  });

  it("stays silent when the tag is absent or says the item is already handled", () => {
    expect(shouldNudge(CONFIG, "tenant-1", change("Outbox/m.md", undefined))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("Outbox/m.md", []))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("Outbox/m.md", ["outbox/delivered"]))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("Reviews/q.md", ["review/answered"]))).toBe(false);
    expect(shouldNudge(CONFIG, "tenant-1", change("Reviews/q.md", ["review/open-later", "review"]))).toBe(false);
  });

  it("stays silent for every other tenant", () => {
    expect(shouldNudge(CONFIG, "tenant-2", change("Outbox/m.md", ["outbox/queued"]))).toBe(false);
  });
});

describe("createNudger", () => {
  it("sends one nudge at once for the first matching change", async () => {
    const h = harness();
    await createNudger(h.deps).noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"]));
    expect(h.sends).toHaveLength(1);
    expect(h.scheduled).toHaveLength(0);
  });

  it("makes no call at all for a change that does not match", async () => {
    const h = harness();
    const nudger = createNudger(h.deps);
    await nudger.noteChanged("tenant-1", change("Projects/a.md", ["outbox/queued"]));
    await nudger.noteChanged("tenant-1", change("Outbox/a.md", ["outbox/delivered"]));
    await nudger.noteChanged("tenant-2", change("Outbox/a.md", ["outbox/queued"]));
    expect(h.sends).toHaveLength(0);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("does nothing when no configuration is present", async () => {
    const h = harness(null);
    const nudger = createNudger(h.deps);
    await nudger.noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"]));
    await nudger.onTrailing("tenant-1");
    expect(h.sends).toHaveLength(0);
    expect(ddb.commandCalls(UpdateCommand)).toHaveLength(0);
  });

  it("coalesces a burst into one immediate nudge and one follow-up at the window's end", async () => {
    const h = harness();
    const nudger = createNudger(h.deps);
    const start = h.clock.now;

    for (let i = 0; i < 12; i++) {
      h.clock.now = start + i * 1_000;
      await nudger.noteChanged("tenant-1", change(`Outbox/burst-${i}.md`, ["outbox/queued"]));
    }
    expect(h.sends).toEqual([start]);
    // Only the first write inside the window schedules the follow-up, timed to the window's end.
    expect(h.scheduled).toEqual([{ tenantId: "tenant-1", delaySeconds: 29, at: start + 1_000 }]);

    h.clock.now = start + NUDGE_WINDOW_MS;
    await nudger.onTrailing("tenant-1");
    expect(h.sends).toEqual([start, start + NUDGE_WINDOW_MS]);
  });

  it("never sends two nudges less than a window apart, even right after a follow-up", async () => {
    const h = harness();
    const nudger = createNudger(h.deps);
    const start = h.clock.now;
    await nudger.noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"]));
    h.clock.now = start + 5_000;
    await nudger.noteChanged("tenant-1", change("Outbox/b.md", ["outbox/queued"]));
    h.clock.now = start + NUDGE_WINDOW_MS;
    await nudger.onTrailing("tenant-1");

    // One second after the follow-up: queued behind the new window, not sent.
    h.clock.now = start + NUDGE_WINDOW_MS + 1_000;
    await nudger.noteChanged("tenant-1", change("Reviews/c.md", ["review/open"]));
    expect(h.sends).toEqual([start, start + NUDGE_WINDOW_MS]);
    expect(h.scheduled.at(-1)).toEqual({ tenantId: "tenant-1", delaySeconds: 29, at: start + NUDGE_WINDOW_MS + 1_000 });

    for (let i = 1; i < h.sends.length; i++) {
      expect(h.sends[i] - h.sends[i - 1]).toBeGreaterThanOrEqual(NUDGE_WINDOW_MS);
    }
  });

  it("sends at once again after a quiet period", async () => {
    const h = harness();
    const nudger = createNudger(h.deps);
    const start = h.clock.now;
    await nudger.noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"]));
    h.clock.now = start + NUDGE_WINDOW_MS + 1;
    await nudger.noteChanged("tenant-1", change("Outbox/b.md", ["outbox/queued"]));
    expect(h.sends).toEqual([start, start + NUDGE_WINDOW_MS + 1]);
    expect(h.scheduled).toHaveLength(0);
  });

  it("swallows a relay failure", async () => {
    const h = harness();
    h.failSend.value = true;
    const nudger = createNudger(h.deps);
    await expect(nudger.noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"]))).resolves.toBeUndefined();
    h.clock.now += NUDGE_WINDOW_MS;
    await expect(nudger.onTrailing("tenant-1")).resolves.toBeUndefined();
    expect(h.sends).toHaveLength(2);
  });

  it("swallows a failing configuration read, throttle and queue", async () => {
    const h = harness();
    const broken = new Error("boom");
    await expect(
      createNudger({ ...h.deps, loadConfig: async () => { throw broken; } }).noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"])),
    ).resolves.toBeUndefined();
    await expect(
      createNudger({ ...h.deps, claim: async () => { throw broken; } }).noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"])),
    ).resolves.toBeUndefined();
    await expect(
      createNudger({ ...h.deps, claim: async () => ({ kind: "trailing", delaySeconds: 5 }), scheduleTrailing: async () => { throw broken; } })
        .noteChanged("tenant-1", change("Outbox/a.md", ["outbox/queued"])),
    ).resolves.toBeUndefined();
    await expect(
      createNudger({ ...h.deps, reopen: async () => { throw broken; } }).onTrailing("tenant-1"),
    ).resolves.toBeUndefined();
    expect(h.sends).toHaveLength(0);
  });

  it("drops a follow-up for a tenant the configuration no longer names", async () => {
    const h = harness();
    await createNudger(h.deps).onTrailing("tenant-2");
    expect(h.sends).toHaveLength(0);
  });

  it("never logs the token, the relay url or a note path", async () => {
    const h = harness();
    h.failSend.value = true;
    await createNudger(h.deps).noteChanged("tenant-1", change("Outbox/private-title.md", ["outbox/queued"]));
    const logged = [...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls].flat().join(" ");
    expect(logged).toContain("relay call failed");
    expect(logged).not.toContain(CONFIG.token);
    expect(logged).not.toContain("relay.example");
    expect(logged).not.toContain("private-title");
  });
});

describe("NudgeThrottle", () => {
  it("keeps its window in one TTL'd item per tenant, apart from subscription rows", async () => {
    const throttle = new NudgeThrottle("TableTest", DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })));
    expect(await throttle.claim("tenant-1", 60_000)).toEqual({ kind: "leading" });
    const input = ddb.commandCalls(UpdateCommand)[0].args[0].input;
    expect(input.TableName).toBe("TableTest");
    expect(input.Key).toEqual({ pk: "TENANT#tenant-1", sk: "NUDGE" });
    expect(items.get("TENANT#tenant-1|NUDGE")).toEqual({ windowEnd: 60_000 + NUDGE_WINDOW_MS, trailing: false, ttl: 60 + 86_400 });
  });

  it("hands out one leading slot, one trailing slot, then coalesces", async () => {
    const throttle = new NudgeThrottle("TableTest", DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })));
    expect(await throttle.claim("tenant-1", 0)).toEqual({ kind: "leading" });
    expect(await throttle.claim("tenant-1", 10_500)).toEqual({ kind: "trailing", delaySeconds: 20 });
    expect(await throttle.claim("tenant-1", 11_000)).toEqual({ kind: "coalesced" });
    expect(await throttle.claim("tenant-1", 29_999)).toEqual({ kind: "coalesced" });
    expect(await throttle.claim("tenant-1", NUDGE_WINDOW_MS)).toEqual({ kind: "leading" });
  });

  it("keeps tenants independent", async () => {
    const throttle = new NudgeThrottle("TableTest", DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })));
    expect(await throttle.claim("tenant-1", 0)).toEqual({ kind: "leading" });
    expect(await throttle.claim("tenant-2", 1)).toEqual({ kind: "leading" });
  });

  it("propagates an error that is not a failed condition", async () => {
    ddb.reset();
    ddb.on(UpdateCommand).rejects(new Error("throttled"));
    const throttle = new NudgeThrottle("TableTest", DynamoDBDocumentClient.from(new DynamoDBClient({ region: "us-east-1" })));
    await expect(throttle.claim("tenant-1", 0)).rejects.toThrow("throttled");
  });
});

describe("postNudge", () => {
  it("posts only the constant body with the bearer token, refusing redirects, under a timeout", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 202 }));
    await postNudge(CONFIG, fetchImpl as unknown as typeof fetch);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://relay.example/nudge");
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual({ authorization: "Bearer test-token", "content-type": "application/json" });
    expect(init.redirect).toBe("error");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // Nothing private: the body is a constant, with no tenant, path, title or content.
    expect(init.body).toBe('{"kind":"sync"}');
    expect(init.body).toBe(NUDGE_BODY);
  });

  it("rejects on a non-2xx answer without echoing the response", async () => {
    const fetchImpl = vi.fn(async () => new Response("secret detail", { status: 502 }));
    await expect(postNudge(CONFIG, fetchImpl as unknown as typeof fetch)).rejects.toThrow("relay answered 502");
  });

  it("rejects when the transport fails", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(postNudge(CONFIG, fetchImpl as unknown as typeof fetch)).rejects.toThrow("fetch failed");
  });
});

describe("trailing message", () => {
  it("round-trips the tenant and nothing else", () => {
    const body = trailingMessageBody("tenant-1");
    expect(body).toBe('{"nudge":{"tenantId":"tenant-1"}}');
    expect(trailingTenant(JSON.parse(body))).toBe("tenant-1");
  });

  it("does not mistake an S3 notification or junk for a trailing message", () => {
    expect(trailingTenant({ Records: [] })).toBeNull();
    expect(trailingTenant({ Event: "s3:TestEvent" })).toBeNull();
    expect(trailingTenant({ nudge: {} })).toBeNull();
    expect(trailingTenant({ nudge: { tenantId: "" } })).toBeNull();
    expect(trailingTenant(null)).toBeNull();
  });
});

describe("buildNudger", () => {
  it("is the no-op unless the parameter name, queue url and table are all set", () => {
    expect(buildNudger({})).toBe(disabledNudger);
    expect(buildNudger({ INDEX_QUEUE_URL: "https://sqs.example/q", SUBSCRIPTIONS_TABLE: "T" })).toBe(disabledNudger);
    expect(buildNudger({ NUDGE_CONFIG_PARAM: "/app/nudge", SUBSCRIPTIONS_TABLE: "T" })).toBe(disabledNudger);
    expect(buildNudger({ NUDGE_CONFIG_PARAM: "/app/nudge", INDEX_QUEUE_URL: "https://sqs.example/q", SUBSCRIPTIONS_TABLE: "T" })).not.toBe(
      disabledNudger,
    );
  });
});
