import { describe, expect, it, vi } from "vitest";
import { PKCE_KEY, REFRESH_TOKEN_KEY, Session } from "../../app/web/auth/session.js";

class MemoryStorage implements Storage {
  private store = new Map<string, string>();
  get length(): number {
    return this.store.size;
  }
  clear(): void {
    this.store.clear();
  }
  getItem(key: string): string | null {
    return this.store.has(key) ? this.store.get(key)! : null;
  }
  key(index: number): string | null {
    return Array.from(this.store.keys())[index] ?? null;
  }
  removeItem(key: string): void {
    this.store.delete(key);
  }
  setItem(key: string, value: string): void {
    this.store.set(key, value);
  }
}

function headersToObject(init: RequestInit | undefined): Record<string, string> {
  const headers = init?.headers;
  if (!headers) return {};
  const out: Record<string, string> = {};
  if (headers instanceof Headers) {
    headers.forEach((v, k) => (out[k.toLowerCase()] = v));
    return out;
  }
  const entries = Array.isArray(headers) ? headers : Object.entries(headers as Record<string, string>);
  for (const [k, v] of entries) out[k.toLowerCase()] = v;
  return out;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const ORIGIN = "https://vault.example.com";

describe("Session", () => {
  it("derives clientId, redirectUri, resource and mcpUrl from the origin", () => {
    const session = new Session({ origin: ORIGIN, storage: new MemoryStorage() });
    expect(session.clientId).toBe(`${ORIGIN}/app/oauth-client.json`);
    expect(session.redirectUri).toBe(`${ORIGIN}/app/callback`);
    expect(session.resource).toBe(`${ORIGIN}/mcp`);
    expect(session.mcpUrl).toBe(session.resource);
  });

  it("beginSignIn navigates to an authorize URL with all required params and stores the verifier", async () => {
    const storage = new MemoryStorage();
    const navigate = vi.fn();
    const session = new Session({ origin: ORIGIN, storage, navigate });

    await session.beginSignIn("/notes/a.md");

    expect(navigate).toHaveBeenCalledTimes(1);
    const url = new URL(navigate.mock.calls[0][0]);
    expect(url.origin + url.pathname).toBe(`${ORIGIN}/oauth/authorize`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe(`${ORIGIN}/app/oauth-client.json`);
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/app/callback`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe(`${ORIGIN}/mcp`);
    expect(typeof url.searchParams.get("code_challenge")).toBe("string");
    expect(url.searchParams.get("code_challenge")!.length).toBeGreaterThan(0);
    expect(typeof url.searchParams.get("state")).toBe("string");
    expect(typeof url.searchParams.get("scope")).toBe("string");
    expect(url.searchParams.get("scope")!.length).toBeGreaterThan(0);

    const stored = JSON.parse(storage.getItem(PKCE_KEY)!);
    expect(stored.state).toBe(url.searchParams.get("state"));
    expect(typeof stored.verifier).toBe("string");
    expect(stored.returnTo).toBe("/notes/a.md");
  });

  it("completeSignIn rejects a mismatched state", async () => {
    const storage = new MemoryStorage();
    storage.setItem(PKCE_KEY, JSON.stringify({ verifier: "v", state: "expected-state", returnTo: "/" }));
    const session = new Session({ origin: ORIGIN, storage });

    await expect(
      session.completeSignIn(`${ORIGIN}/app/callback?code=abc&state=wrong-state`),
    ).rejects.toThrow();
  });

  it("completeSignIn rejects when iss is present and does not match the origin", async () => {
    const storage = new MemoryStorage();
    storage.setItem(PKCE_KEY, JSON.stringify({ verifier: "v", state: "s1", returnTo: "/" }));
    const session = new Session({ origin: ORIGIN, storage });

    await expect(
      session.completeSignIn(`${ORIGIN}/app/callback?code=abc&state=s1&iss=https://evil.example.com`),
    ).rejects.toThrow();
  });

  it("completeSignIn posts the correct form body and stores tokens", async () => {
    const storage = new MemoryStorage();
    storage.setItem(PKCE_KEY, JSON.stringify({ verifier: "the-verifier", state: "s1", returnTo: "/notes/a.md" }));

    let seen: { url: string; headers: Record<string, string>; body: URLSearchParams } | undefined;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = {
        url: String(input),
        headers: headersToObject(init),
        body: new URLSearchParams(String(init?.body)),
      };
      return jsonResponse(200, {
        access_token: "access-1",
        refresh_token: "refresh-1",
        token_type: "Bearer",
        expires_in: 3600,
      });
    });

    const session = new Session({ origin: ORIGIN, storage, fetchImpl });
    const { returnTo } = await session.completeSignIn(`${ORIGIN}/app/callback?code=the-code&state=s1&iss=${ORIGIN}`);

    expect(returnTo).toBe("/notes/a.md");
    expect(seen!.url).toBe(`${ORIGIN}/oauth/token`);
    expect(seen!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(seen!.body.get("grant_type")).toBe("authorization_code");
    expect(seen!.body.get("code")).toBe("the-code");
    expect(seen!.body.get("code_verifier")).toBe("the-verifier");
    expect(seen!.body.get("client_id")).toBe(`${ORIGIN}/app/oauth-client.json`);
    expect(seen!.body.get("redirect_uri")).toBe(`${ORIGIN}/app/callback`);
    expect(seen!.body.get("resource")).toBe(`${ORIGIN}/mcp`);

    expect(session.getAccessToken()).toBe("access-1");
    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBe("refresh-1");
    expect(storage.getItem(PKCE_KEY)).toBeNull();
    expect(session.hasRefreshToken()).toBe(true);
  });

  it("refresh rotates the access and refresh tokens", async () => {
    const storage = new MemoryStorage();
    storage.setItem(REFRESH_TOKEN_KEY, "refresh-old");

    let seenBody: URLSearchParams | undefined;
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      seenBody = new URLSearchParams(String(init?.body));
      return jsonResponse(200, {
        access_token: "access-2",
        refresh_token: "refresh-new",
        token_type: "Bearer",
        expires_in: 3600,
      });
    });

    const session = new Session({ origin: ORIGIN, storage, fetchImpl });
    const token = await session.refresh();

    expect(token).toBe("access-2");
    expect(session.getAccessToken()).toBe("access-2");
    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBe("refresh-new");
    expect(seenBody!.get("grant_type")).toBe("refresh_token");
    expect(seenBody!.get("refresh_token")).toBe("refresh-old");
    expect(seenBody!.get("client_id")).toBe(`${ORIGIN}/app/oauth-client.json`);
    expect(seenBody!.get("resource")).toBe(`${ORIGIN}/mcp`);
  });

  it("refresh clears both tokens and returns null on a rejected (400) refresh_token", async () => {
    const storage = new MemoryStorage();
    storage.setItem(REFRESH_TOKEN_KEY, "refresh-old");
    const fetchImpl = vi.fn(async () =>
      jsonResponse(400, { error: "invalid_grant", error_description: "refresh_token is invalid, expired, or already rotated" }),
    );

    const session = new Session({ origin: ORIGIN, storage, fetchImpl });
    const token = await session.refresh();

    expect(token).toBeNull();
    expect(session.getAccessToken()).toBeNull();
    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBeNull();
  });

  it("refresh de-dupes concurrent callers into a single network call (no spurious sign-out from a rotated-away token)", async () => {
    const storage = new MemoryStorage();
    storage.setItem(REFRESH_TOKEN_KEY, "refresh-old");
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls++;
      return jsonResponse(200, {
        access_token: "access-2",
        refresh_token: "refresh-new",
        token_type: "Bearer",
        expires_in: 3600,
      });
    });

    const session = new Session({ origin: ORIGIN, storage, fetchImpl });
    const [a, b, c] = await Promise.all([session.refresh(), session.refresh(), session.refresh()]);

    expect(calls).toBe(1);
    expect(a).toBe("access-2");
    expect(b).toBe("access-2");
    expect(c).toBe("access-2");
    expect(session.getAccessToken()).toBe("access-2");
    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBe("refresh-new");

    // A later, separate refresh (e.g. the next time the access token
    // expires) issues a new network call rather than reusing the settled one.
    const token2 = await session.refresh();
    expect(calls).toBe(2);
    expect(token2).toBe("access-2");
  });

  it("refresh returns null without a network call when there is no refresh token", async () => {
    const storage = new MemoryStorage();
    const fetchImpl = vi.fn();
    const session = new Session({ origin: ORIGIN, storage, fetchImpl });

    const token = await session.refresh();

    expect(token).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("signOut clears the in-memory access token and the stored refresh token", async () => {
    const storage = new MemoryStorage();
    storage.setItem(REFRESH_TOKEN_KEY, "refresh-old");
    storage.setItem(PKCE_KEY, "whatever");
    const fetchImpl = vi.fn(async () =>
      jsonResponse(200, { access_token: "a", refresh_token: "r", token_type: "Bearer", expires_in: 3600 }),
    );
    const session = new Session({ origin: ORIGIN, storage, fetchImpl });
    storage.setItem(PKCE_KEY, JSON.stringify({ verifier: "v", state: "s1", returnTo: "/" }));
    await session.completeSignIn(`${ORIGIN}/app/callback?code=c&state=s1`);
    expect(session.getAccessToken()).toBe("a");

    session.signOut();

    expect(session.getAccessToken()).toBeNull();
    expect(storage.getItem(REFRESH_TOKEN_KEY)).toBeNull();
    expect(storage.getItem(PKCE_KEY)).toBeNull();
    expect(session.hasRefreshToken()).toBe(false);
  });
});
