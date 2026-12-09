import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthContext } from "../../src/core/types.js";
import type { Subscription } from "../../src/aws/subscriptions-store.js";

const { fakeStoreMethods, resetFakeStore } = vi.hoisted(() => {
  function makeItems() {
    return new Map<string, Subscription>();
  }
  let items = makeItems();

  const put = async (sub: Subscription) => {
    items.set(`${sub.pk}#${sub.sk}`, sub);
  };
  const get = async (tenantId: string, id: string) => items.get(`TENANT#${tenantId}#SUB#${id}`);
  const del = async (tenantId: string, id: string) => {
    items.delete(`TENANT#${tenantId}#SUB#${id}`);
  };
  const listByTenant = async (tenantId: string) =>
    [...items.values()].filter((i) => i.pk === `TENANT#${tenantId}`);
  const findByKey = async (tenantId: string, key: string) =>
    (await listByTenant(tenantId)).find((i) => i.key === key);

  return {
    fakeStoreMethods: { put, get, delete: del, listByTenant, findByKey },
    resetFakeStore: () => {
      items = makeItems();
    },
  };
});

vi.mock("../../src/aws/subscriptions-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/aws/subscriptions-store.js")>();
  return {
    ...actual,
    SubscriptionsStore: vi.fn().mockImplementation(function FakeSubscriptionsStore() {
      return fakeStoreMethods;
    }),
  };
});

const assertPublicHttpsUrl = vi.fn().mockResolvedValue(undefined);
const verifyCallback = vi.fn().mockResolvedValue(undefined);
const deliver = vi.fn().mockResolvedValue("ok");

vi.mock("../../src/aws/webhooks.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/aws/webhooks.js")>();
  return {
    ...actual,
    assertPublicHttpsUrl: (...args: Parameters<typeof actual.assertPublicHttpsUrl>) => assertPublicHttpsUrl(...args),
    verifyCallback: (...args: Parameters<typeof actual.verifyCallback>) => verifyCallback(...args),
    deliver: (...args: Parameters<typeof actual.deliver>) => deliver(...args),
  };
});

const { handleEventsMethod, publishNoteChanged } = await import("../../src/mcp/events.js");

function ctx(tenantId: string): AuthContext {
  return { tenantId, subject: `${tenantId}@example.com`, scopes: ["mcp"], clientId: null };
}

const VALID_SECRET = "whsec_" + Buffer.from("a".repeat(32)).toString("base64");

beforeEach(() => {
  resetFakeStore();
  assertPublicHttpsUrl.mockClear().mockResolvedValue(undefined);
  verifyCallback.mockClear().mockResolvedValue(undefined);
  deliver.mockClear().mockResolvedValue("ok");
});

describe("handleEventsMethod: events/list", () => {
  it("returns the note.changed event with webhook delivery and schemas", async () => {
    const res = await handleEventsMethod(ctx("matt"), { id: 1, method: "events/list" });
    expect("result" in res && res.result).toMatchObject({
      events: [
        expect.objectContaining({
          name: "note.changed",
          delivery: ["webhook"],
          inputSchema: expect.any(Object),
          payloadSchema: expect.any(Object),
        }),
      ],
    });
  });
});

describe("handleEventsMethod: unknown method", () => {
  it("returns JSON-RPC -32601", async () => {
    const res = await handleEventsMethod(ctx("matt"), { id: 2, method: "events/nope" });
    expect("error" in res && res.error).toMatchObject({ code: -32601 });
  });
});

describe("handleEventsMethod: events/subscribe", () => {
  it("validates params and returns -32602 on malformed input", async () => {
    const res = await handleEventsMethod(ctx("matt"), {
      id: 3,
      method: "events/subscribe",
      params: { name: "note.changed" }, // missing delivery
    });
    expect("error" in res && res.error?.code).toBe(-32602);
  });

  it("rejects a secret that is not whsec_<base64> of 24-64 bytes", async () => {
    const res = await handleEventsMethod(ctx("matt"), {
      id: 4,
      method: "events/subscribe",
      params: {
        name: "note.changed",
        arguments: {},
        delivery: { mode: "webhook", url: "https://example.com/hook", secret: "whsec_" + Buffer.from("short").toString("base64") },
      },
    });
    expect("error" in res && res.error?.code).toBe(-32602);
    expect(verifyCallback).not.toHaveBeenCalled();
  });

  it("returns an id and stores the secret, running the verification callback", async () => {
    const res = await handleEventsMethod(ctx("matt"), {
      id: 5,
      method: "events/subscribe",
      params: {
        name: "note.changed",
        arguments: { path_prefix: "Projects/" },
        delivery: { mode: "webhook", url: "https://example.com/hook", secret: VALID_SECRET },
      },
    });

    expect("result" in res).toBe(true);
    const result = (res as { result: { id: string; refreshBefore: string; cursor: null; truncated: boolean } }).result;
    expect(typeof result.id).toBe("string");
    expect(result.cursor).toBeNull();
    expect(result.truncated).toBe(false);
    expect(new Date(result.refreshBefore).getTime()).toBeGreaterThan(Date.now());

    expect(assertPublicHttpsUrl).toHaveBeenCalledWith("https://example.com/hook");
    expect(verifyCallback).toHaveBeenCalledWith("https://example.com/hook", VALID_SECRET, result.id);

    const stored = await fakeStoreMethods.get("matt", result.id);
    expect(stored?.secret).toBe(VALID_SECRET);
    expect(stored?.arguments).toEqual({ path_prefix: "Projects/" });
  });

  it("returns the same id when subscribing twice with the same key", async () => {
    const params = {
      name: "note.changed",
      arguments: { tag: "recipe" },
      delivery: { mode: "webhook", url: "https://example.com/hook2", secret: VALID_SECRET },
    };

    const first = await handleEventsMethod(ctx("matt"), { id: 6, method: "events/subscribe", params });
    const second = await handleEventsMethod(ctx("matt"), { id: 7, method: "events/subscribe", params });

    const firstId = (first as { result: { id: string } }).result.id;
    const secondId = (second as { result: { id: string } }).result.id;
    expect(secondId).toBe(firstId);

    const all = await fakeStoreMethods.listByTenant("matt");
    expect(all).toHaveLength(1);
  });

  it("surfaces a failed verification callback as -32602 and does not store the subscription", async () => {
    verifyCallback.mockRejectedValueOnce(new Error("no echo"));
    const res = await handleEventsMethod(ctx("matt"), {
      id: 8,
      method: "events/subscribe",
      params: {
        name: "note.changed",
        arguments: {},
        delivery: { mode: "webhook", url: "https://example.com/hook3", secret: VALID_SECRET },
      },
    });
    expect("error" in res && res.error?.code).toBe(-32602);
    const all = await fakeStoreMethods.listByTenant("matt");
    expect(all).toHaveLength(0);
  });

  it("scopes subscriptions by tenant: another tenant cannot see or reuse this id", async () => {
    const params = {
      name: "note.changed",
      arguments: {},
      delivery: { mode: "webhook", url: "https://example.com/hook4", secret: VALID_SECRET },
    };
    const mattRes = await handleEventsMethod(ctx("matt"), { id: 9, method: "events/subscribe", params });
    const mattId = (mattRes as { result: { id: string } }).result.id;

    // Same (name, arguments, url) key but a different tenant: must be treated
    // as an independent subscription, not a match for matt's id.
    const otherRes = await handleEventsMethod(ctx("other-tenant"), { id: 10, method: "events/subscribe", params });
    const otherId = (otherRes as { result: { id: string } }).result.id;

    expect(await fakeStoreMethods.get("other-tenant", mattId)).toBeUndefined();
    expect(await fakeStoreMethods.get("matt", otherId)).toBeUndefined();

    const mattSubs = await fakeStoreMethods.listByTenant("matt");
    const otherSubs = await fakeStoreMethods.listByTenant("other-tenant");
    expect(mattSubs).toHaveLength(1);
    expect(otherSubs).toHaveLength(1);
  });
});

describe("handleEventsMethod: events/unsubscribe", () => {
  it("is idempotent and returns {} for an unknown subscription", async () => {
    const res = await handleEventsMethod(ctx("matt"), {
      id: 11,
      method: "events/unsubscribe",
      params: {
        name: "note.changed",
        arguments: {},
        delivery: { mode: "webhook", url: "https://example.com/never-subscribed" },
      },
    });
    expect("result" in res && res.result).toEqual({});
  });

  it("removes a known subscription", async () => {
    const subscribeParams = {
      name: "note.changed",
      arguments: {},
      delivery: { mode: "webhook", url: "https://example.com/hook5", secret: VALID_SECRET },
    };
    await handleEventsMethod(ctx("matt"), { id: 12, method: "events/subscribe", params: subscribeParams });
    expect(await fakeStoreMethods.listByTenant("matt")).toHaveLength(1);

    const unsubRes = await handleEventsMethod(ctx("matt"), {
      id: 13,
      method: "events/unsubscribe",
      params: {
        name: "note.changed",
        arguments: {},
        delivery: { mode: "webhook", url: "https://example.com/hook5" },
      },
    });

    expect("result" in unsubRes && unsubRes.result).toEqual({});
    expect(await fakeStoreMethods.listByTenant("matt")).toHaveLength(0);
  });
});

describe("publishNoteChanged", () => {
  async function subscribe(tenantId: string, args: Record<string, unknown>, url: string) {
    await handleEventsMethod(ctx(tenantId), {
      id: 100,
      method: "events/subscribe",
      params: { name: "note.changed", arguments: args, delivery: { mode: "webhook", url, secret: VALID_SECRET } },
    });
  }

  it("delivers only to subscriptions whose path_prefix matches", async () => {
    await subscribe("matt", { path_prefix: "Projects/" }, "https://example.com/a");
    await subscribe("matt", { path_prefix: "Journal/" }, "https://example.com/b");

    await publishNoteChanged("matt", { path: "Projects/Thornrail.md", kind: "updated", vault: "v1" });

    expect(deliver).toHaveBeenCalledTimes(1);
    const [sub] = deliver.mock.calls[0]!;
    expect((sub as Subscription).url).toBe("https://example.com/a");
  });

  it("delivers only to subscriptions whose tag matches, ignoring a leading #", async () => {
    await subscribe("matt", { tag: "#recipe" }, "https://example.com/c");
    await subscribe("matt", { tag: "todo" }, "https://example.com/d");

    await publishNoteChanged("matt", { path: "x.md", kind: "created", tags: ["recipe"], vault: "v1" });

    expect(deliver).toHaveBeenCalledTimes(1);
    const [sub] = deliver.mock.calls[0]!;
    expect((sub as Subscription).url).toBe("https://example.com/c");
  });

  it("delivers to a subscription with no arguments regardless of payload", async () => {
    await subscribe("matt", {}, "https://example.com/e");

    await publishNoteChanged("matt", { path: "anything.md", kind: "deleted", vault: "v1" });

    expect(deliver).toHaveBeenCalledTimes(1);
  });

  it("never throws even if deliver rejects", async () => {
    await subscribe("matt", {}, "https://example.com/f");
    deliver.mockRejectedValueOnce(new Error("boom"));

    await expect(publishNoteChanged("matt", { path: "x.md", kind: "updated", vault: "v1" })).resolves.toBeUndefined();
  });
});
