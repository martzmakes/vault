// Security properties of the authorization-code flow (final review C1, I6,
// and the RFC 8707 `resource` binding). DynamoDB is an in-memory map behind
// aws-sdk-client-mock so the whole authorize -> approve -> token flow runs
// end to end against the real handler.
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteCommand,
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { tenantIdForEmail } from "../../lib/tenants.js";

process.env.PUBLIC_HOST = "vault.example.test";
process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
process.env.OAUTH_TABLE = "t";
process.env.ALLOWED_EMAILS = "owner@example.com";
process.env.SES_FROM_ADDRESS = "noreply@vault.example.test";

const { handler } = await import("../../src/oauth/handler.js");
const { mintAccessToken, mintSsoToken, verifyJwt } = await import("../../src/oauth/jwt.js");

const ddbMock = mockClient(DynamoDBDocumentClient);
const sesMock = mockClient(SESv2Client);

const OWNER = "owner@example.com";
const RESOURCE = "https://vault.example.test/mcp";
const LEGIT_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "a-sufficiently-long-pkce-code-verifier-0123456789abcdefghij";
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

type Result = { statusCode: number; headers: Record<string, string>; body: string; cookies?: string[] };

let store: Map<string, Record<string, unknown>>;
const key = (k: { pk: unknown; sk: unknown }) => `${String(k.pk)}|${String(k.sk)}`;

function installFakeDdb() {
  store = new Map();
  ddbMock.reset();
  ddbMock.on(PutCommand).callsFake((input) => {
    const item = input.Item as Record<string, unknown>;
    store.set(key(item as { pk: unknown; sk: unknown }), item);
    return {};
  });
  ddbMock.on(GetCommand).callsFake((input) => ({ Item: store.get(key(input.Key)) }));
  ddbMock.on(DeleteCommand).callsFake((input) => {
    const k = key(input.Key);
    if (input.ConditionExpression && !store.has(k)) {
      const err = new Error("The conditional request failed");
      err.name = "ConditionalCheckFailedException";
      throw err;
    }
    store.delete(k);
    return {};
  });
  ddbMock.on(UpdateCommand).resolves({});
}

function event(opts: {
  method: string;
  path: string;
  query?: Record<string, string>;
  body?: string;
  contentType?: string;
  cookies?: string[];
}): APIGatewayProxyEventV2 {
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: opts.path,
    rawQueryString: opts.query ? new URLSearchParams(opts.query).toString() : "",
    headers: opts.contentType ? { "content-type": opts.contentType } : {},
    queryStringParameters: opts.query,
    cookies: opts.cookies,
    body: opts.body,
    requestContext: {
      http: { method: opts.method, path: opts.path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "vitest" },
    } as APIGatewayProxyEventV2["requestContext"],
    isBase64Encoded: false,
  } as APIGatewayProxyEventV2;
}

async function call(e: APIGatewayProxyEventV2): Promise<Result> {
  return (await handler(e, {} as never, undefined as never)) as Result;
}

async function register(redirectUris: string[], clientName = "Claude"): Promise<Result> {
  return call(
    event({
      method: "POST",
      path: "/oauth/register",
      body: JSON.stringify({ redirect_uris: redirectUris, client_name: clientName }),
      contentType: "application/json",
    }),
  );
}

async function registeredClientId(redirectUris = [LEGIT_REDIRECT], clientName = "Claude"): Promise<string> {
  const res = await register(redirectUris, clientName);
  expect(res.statusCode).toBe(201);
  return JSON.parse(res.body).client_id as string;
}

function authorizeQuery(clientId: string, overrides: Record<string, string> = {}): Record<string, string> {
  return {
    client_id: clientId,
    redirect_uri: LEGIT_REDIRECT,
    response_type: "code",
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "st-123",
    resource: RESOURCE,
    ...overrides,
  };
}

async function authorize(query: Record<string, string>, cookies?: string[]): Promise<Result> {
  return call(event({ method: "GET", path: "/oauth/authorize", query, cookies }));
}

async function ssoCookie(email = OWNER): Promise<string[]> {
  const token = await mintSsoToken({ email, tenantId: "matt" }, 3600);
  return [`obsidian_mcp_sso=${encodeURIComponent(token)}`];
}

function hiddenField(html: string, name: string): string {
  const m = new RegExp(`name="${name}" value="([^"]+)"`).exec(html);
  if (!m) throw new Error(`no hidden field ${name}`);
  return m[1];
}

async function approve(fields: Record<string, string>, cookies?: string[]): Promise<Result> {
  return call(
    event({
      method: "POST",
      path: "/oauth/approve",
      body: new URLSearchParams(fields).toString(),
      contentType: "application/x-www-form-urlencoded",
      cookies,
    }),
  );
}

async function token(fields: Record<string, string>): Promise<Result> {
  return call(
    event({
      method: "POST",
      path: "/oauth/token",
      body: new URLSearchParams(fields).toString(),
      contentType: "application/x-www-form-urlencoded",
    }),
  );
}

/** Full happy path up to an issued code, via the SSO consent page. */
async function issuedCode(clientId: string): Promise<string> {
  const cookies = await ssoCookie();
  const page = await authorize(authorizeQuery(clientId), cookies);
  expect(page.statusCode).toBe(200);
  const res = await approve(
    {
      oauth_code: hiddenField(page.body, "oauth_code"),
      csrf_token: hiddenField(page.body, "csrf_token"),
      decision: "approve",
    },
    cookies,
  );
  expect(res.statusCode).toBe(302);
  const code = new URL(res.headers.location).searchParams.get("code");
  expect(code).toBeTruthy();
  return code!;
}

beforeEach(() => {
  installFakeDdb();
  sesMock.reset();
  sesMock.on(SendEmailCommand).resolves({});
});

describe("POST /oauth/register", () => {
  it("rejects dangerous or malformed redirect URIs", async () => {
    for (const bad of ["javascript:alert(1)", "data:text/html,hi", "http://attacker.example/cb", "https://x.example/cb#frag", "not a url"]) {
      const res = await register([bad]);
      expect(res.statusCode, bad).toBe(400);
      expect(JSON.parse(res.body).error).toBe("invalid_redirect_uri");
    }
  });

  it("accepts https, loopback http and private-use schemes", async () => {
    const res = await register(["https://claude.ai/cb", "http://localhost:33418/callback", "cursor://anysphere.cursor-retrieval/oauth/callback"]);
    expect(res.statusCode).toBe(201);
  });
});

describe("GET /oauth/authorize client + redirect validation (C1)", () => {
  it("rejects an unregistered client_id with an error and no redirect, even with an SSO cookie", async () => {
    const res = await authorize(
      authorizeQuery("anything", { redirect_uri: "https://attacker.example/cb" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
    expect(JSON.parse(res.body).error).toBe("invalid_client");
  });

  it("rejects a registered client whose redirect_uri does not exactly match", async () => {
    const clientId = await registeredClientId();
    for (const redirect of ["https://attacker.example/cb", `${LEGIT_REDIRECT}/`, `${LEGIT_REDIRECT}?x=1`]) {
      const res = await authorize(authorizeQuery(clientId, { redirect_uri: redirect }), await ssoCookie());
      expect(res.statusCode, redirect).toBe(400);
      expect(res.headers.location).toBeUndefined();
    }
  });

  it("rejects a CIMD client whose document does not list the redirect_uri", async () => {
    const cimdId = "https://client.example.com/oauth/metadata.json";
    store.set(`CLIENTDOC#${createHash("sha256").update(cimdId).digest("hex")}|DOC`, {
      pk: "x",
      sk: "DOC",
      doc: { client_id: cimdId, client_name: "Example", redirect_uris: ["https://client.example.com/cb"] },
    });
    const bad = await authorize(authorizeQuery(cimdId, { redirect_uri: "https://attacker.example/cb" }), await ssoCookie());
    expect(bad.statusCode).toBe(400);
    expect(bad.headers.location).toBeUndefined();

    const good = await authorize(authorizeQuery(cimdId, { redirect_uri: "https://client.example.com/cb" }), await ssoCookie());
    expect(good.statusCode).toBe(200);
    expect(good.body).toContain("Example");
    expect(good.body).toContain("client.example.com");
  });

  it("rejects a resource other than https://vault.example.test/mcp (RFC 8707)", async () => {
    const clientId = await registeredClientId();
    const res = await authorize(authorizeQuery(clientId, { resource: "https://other.example/mcp" }));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("invalid_target");
  });
});

describe("GET /oauth/authorize loopback redirect_uri port tolerance (RFC 8252 §7.3)", () => {
  function putCimdDoc(cimdId: string, redirectUris: string[], clientName = "Example") {
    store.set(`CLIENTDOC#${createHash("sha256").update(cimdId).digest("hex")}|DOC`, {
      pk: "x",
      sk: "DOC",
      doc: { client_id: cimdId, client_name: clientName, redirect_uris: redirectUris },
    });
  }

  it("accepts an ephemeral port against a loopback 127.0.0.1 registration", async () => {
    const cimdId = "https://chatgpt.com/oauth/codex/abc/client.json";
    putCimdDoc(cimdId, ["http://127.0.0.1/callback/abc"]);
    const res = await authorize(
      authorizeQuery(cimdId, { redirect_uri: "http://127.0.0.1:53124/callback/abc" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(200);
  });

  it("accepts an ephemeral port against a loopback localhost registration", async () => {
    const cimdId = "https://chatgpt.com/oauth/codex/def/client.json";
    putCimdDoc(cimdId, ["http://localhost/callback/abc"]);
    const res = await authorize(
      authorizeQuery(cimdId, { redirect_uri: "http://localhost:4000/callback/abc" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(200);
  });

  it("rejects a loopback redirect_uri whose path does not match", async () => {
    const cimdId = "https://chatgpt.com/oauth/codex/ghi/client.json";
    putCimdDoc(cimdId, ["http://127.0.0.1/callback/abc"]);
    const res = await authorize(
      authorizeQuery(cimdId, { redirect_uri: "http://127.0.0.1:53124/other" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(400);
    expect(res.headers.location).toBeUndefined();
  });

  it("rejects a scheme mismatch even on loopback", async () => {
    const cimdId = "https://chatgpt.com/oauth/codex/jkl/client.json";
    putCimdDoc(cimdId, ["http://127.0.0.1/callback/abc"]);
    const res = await authorize(
      authorizeQuery(cimdId, { redirect_uri: "https://127.0.0.1:53124/callback/abc" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(400);
  });

  it("rejects a different loopback-like hostname", async () => {
    const cimdId = "https://chatgpt.com/oauth/codex/mno/client.json";
    putCimdDoc(cimdId, ["http://127.0.0.1/callback/abc"]);
    const res = await authorize(
      authorizeQuery(cimdId, { redirect_uri: "http://127.0.0.2:53124/callback/abc" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(400);
  });

  it("does not tolerate a port mismatch for a non-loopback registered host", async () => {
    const cimdId = "https://chatgpt.com/oauth/codex/pqr/client.json";
    putCimdDoc(cimdId, ["https://example.com/cb"]);
    const res = await authorize(
      authorizeQuery(cimdId, { redirect_uri: "https://example.com:8443/cb" }),
      await ssoCookie(),
    );
    expect(res.statusCode).toBe(400);
  });
});

describe("SSO cookie shows a consent page instead of auto-approving (C1)", () => {
  it("renders a consent page naming the client and redirect host, with no redirect", async () => {
    const clientId = await registeredClientId([LEGIT_REDIRECT], "Evil <script>App</script>");
    const res = await authorize(authorizeQuery(clientId), await ssoCookie());
    expect(res.statusCode).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.body).toContain('action="/oauth/approve"');
    expect(res.body).toContain('method="POST"');
    expect(res.body).toContain("claude.ai");
    expect(res.body).toContain("Evil &lt;script&gt;App&lt;/script&gt;");
    expect(res.body).not.toContain("<script>App");
    expect(hiddenField(res.body, "csrf_token").length).toBeGreaterThan(20);
    // Nothing approved yet.
    const approved = [...store.values()].filter((i) => String(i.pk).startsWith("AUTH#") && i.approved === true);
    expect(approved).toHaveLength(0);
  });

  it("ignores a cookie that holds an MCP access token (pre-I6 cookie) and shows the sign-in page", async () => {
    const clientId = await registeredClientId();
    const accessToken = await mintAccessToken({ email: OWNER, tenantId: "matt", scopes: [] });
    const res = await authorize(authorizeQuery(clientId), [`obsidian_mcp_sso=${encodeURIComponent(accessToken)}`]);
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('action="/oauth/email"');
    expect(res.body).not.toContain("/oauth/approve");
  });

  it("without a cookie shows the magic-link sign-in page naming the redirect host", async () => {
    const clientId = await registeredClientId();
    const res = await authorize(authorizeQuery(clientId));
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('action="/oauth/email"');
    expect(res.body).toContain("claude.ai");
  });
});

describe("POST /oauth/approve (C1)", () => {
  it("rejects a wrong CSRF token", async () => {
    const clientId = await registeredClientId();
    const cookies = await ssoCookie();
    const page = await authorize(authorizeQuery(clientId), cookies);
    const res = await approve(
      { oauth_code: hiddenField(page.body, "oauth_code"), csrf_token: "forged", decision: "approve" },
      cookies,
    );
    expect(res.statusCode).toBe(403);
    expect(res.headers.location).toBeUndefined();
    // Browser-facing error states render an HTML page, not a JSON error body.
    expect(res.body).toContain('data-error="access_denied"');
  });

  it("does not approve without the SSO session cookie (falls back to sign-in)", async () => {
    const clientId = await registeredClientId();
    const cookies = await ssoCookie();
    const page = await authorize(authorizeQuery(clientId), cookies);
    const res = await approve({
      oauth_code: hiddenField(page.body, "oauth_code"),
      csrf_token: hiddenField(page.body, "csrf_token"),
      decision: "approve",
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.location).toBeUndefined();
    expect(res.body).toContain('action="/oauth/email"');
  });

  it("redirects with a fresh code (not the request id) on Approve", async () => {
    const clientId = await registeredClientId();
    const cookies = await ssoCookie();
    const page = await authorize(authorizeQuery(clientId), cookies);
    const requestId = hiddenField(page.body, "oauth_code");
    const res = await approve(
      { oauth_code: requestId, csrf_token: hiddenField(page.body, "csrf_token"), decision: "approve" },
      cookies,
    );
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe(LEGIT_REDIRECT);
    expect(location.searchParams.get("state")).toBe("st-123");
    expect(location.searchParams.get("iss")).toBe("https://vault.example.test");
    expect(location.searchParams.get("code")).not.toBe(requestId);

    // The request id is not redeemable, even with the right verifier.
    const redeemId = await token({
      grant_type: "authorization_code",
      code: requestId,
      code_verifier: VERIFIER,
      client_id: clientId,
      redirect_uri: LEGIT_REDIRECT,
    });
    expect(redeemId.statusCode).toBe(400);
    expect(JSON.parse(redeemId.body).error).toBe("invalid_grant");
  });

  it("redirects with error=access_denied on Deny and issues no code", async () => {
    const clientId = await registeredClientId();
    const cookies = await ssoCookie();
    const page = await authorize(authorizeQuery(clientId), cookies);
    const res = await approve(
      { oauth_code: hiddenField(page.body, "oauth_code"), csrf_token: hiddenField(page.body, "csrf_token"), decision: "deny" },
      cookies,
    );
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("code")).toBeNull();
  });
});

describe("POST /oauth/token binding (C1 + RFC 8707)", () => {
  it("issues an MCP access token for the matching client, redirect_uri, resource and verifier", async () => {
    const clientId = await registeredClientId();
    const code = await issuedCode(clientId);
    const res = await token({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      client_id: clientId,
      redirect_uri: LEGIT_REDIRECT,
      resource: RESOURCE,
    });
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    const verified = await verifyJwt(body.access_token);
    expect(verified).toMatchObject({ email: OWNER, tenantId: tenantIdForEmail(OWNER) });
    expect(typeof body.refresh_token).toBe("string");
  });

  it("rejects a different client_id, and a missing one", async () => {
    const clientId = await registeredClientId();
    const otherClient = await registeredClientId(["https://attacker.example/cb"], "Attacker");
    const code = await issuedCode(clientId);
    for (const cid of [otherClient, ""]) {
      const res = await token({ grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: cid });
      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe("invalid_grant");
    }
  });

  it("rejects a redirect_uri that differs from the authorization request", async () => {
    const clientId = await registeredClientId([LEGIT_REDIRECT, "https://claude.ai/other"]);
    const code = await issuedCode(clientId);
    const res = await token({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      client_id: clientId,
      redirect_uri: "https://claude.ai/other",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("invalid_grant");
  });

  it("rejects a resource other than the MCP endpoint (invalid_target)", async () => {
    const clientId = await registeredClientId();
    const code = await issuedCode(clientId);
    const res = await token({
      grant_type: "authorization_code",
      code,
      code_verifier: VERIFIER,
      client_id: clientId,
      resource: "https://other.example/mcp",
    });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("invalid_target");
  });

  it("rejects a wrong PKCE verifier", async () => {
    const clientId = await registeredClientId();
    const code = await issuedCode(clientId);
    const res = await token({ grant_type: "authorization_code", code, code_verifier: "wrong-verifier", client_id: clientId });
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toBe("invalid_grant");
  });

  it("redeems a code at most once", async () => {
    const clientId = await registeredClientId();
    const code = await issuedCode(clientId);
    const fields = { grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: clientId };
    expect((await token(fields)).statusCode).toBe(200);
    const second = await token(fields);
    expect(second.statusCode).toBe(400);
    expect(JSON.parse(second.body).error).toBe("invalid_grant");
  });
});

describe("magic-link path (no cookie)", () => {
  it("emails a link naming the client and redirect host, and the callback issues a code plus an SSO-only cookie", async () => {
    const clientId = await registeredClientId([LEGIT_REDIRECT], "Claude");
    const page = await authorize(authorizeQuery(clientId));
    const requestId = hiddenField(page.body, "oauth_code");

    const sent = await call(
      event({
        method: "POST",
        path: "/oauth/email",
        body: new URLSearchParams({ email: OWNER, oauth_code: requestId }).toString(),
        contentType: "application/x-www-form-urlencoded",
      }),
    );
    expect(sent.statusCode).toBe(200);

    const email = sesMock.commandCalls(SendEmailCommand)[0]!.args[0].input;
    expect(email.Content?.Simple?.Subject?.Data).toContain("claude.ai");
    const text = email.Content?.Simple?.Body?.Text?.Data ?? "";
    expect(text).toContain("Approve access for claude.ai");
    expect(text).toContain("Claude");
    const link = /https:\/\/vault\.example\.test\/oauth\/callback\?token=[^\s]+/.exec(text)![0];
    const magicToken = new URL(link).searchParams.get("token")!;

    const cb = await call(event({ method: "GET", path: "/oauth/callback", query: { token: magicToken } }));
    expect(cb.statusCode).toBe(302);
    const code = new URL(cb.headers.location).searchParams.get("code")!;
    expect(code).not.toBe(requestId);

    // The SSO cookie is not an MCP bearer token (I6).
    const cookie = cb.cookies![0];
    const cookieJwt = decodeURIComponent(/obsidian_mcp_sso=([^;]+)/.exec(cookie)![1]);
    await expect(verifyJwt(cookieJwt)).rejects.toThrow();

    const res = await token({ grant_type: "authorization_code", code, code_verifier: VERIFIER, client_id: clientId });
    expect(res.statusCode).toBe(200);
  });
});

describe("browser-facing error states render HTML, not JSON", () => {
  it("POST /oauth/email with an invalid email renders the invalid-request page, same status code", async () => {
    const clientId = await registeredClientId();
    const page = await authorize(authorizeQuery(clientId));
    const requestId = hiddenField(page.body, "oauth_code");

    const res = await call(
      event({
        method: "POST",
        path: "/oauth/email",
        body: new URLSearchParams({ email: "not-an-email", oauth_code: requestId }).toString(),
        contentType: "application/x-www-form-urlencoded",
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain('data-error="invalid_request"');
  });

  it("POST /oauth/email with an unknown oauth_code renders the invalid-request page", async () => {
    const res = await call(
      event({
        method: "POST",
        path: "/oauth/email",
        body: new URLSearchParams({ email: OWNER, oauth_code: "no-such-request" }).toString(),
        contentType: "application/x-www-form-urlencoded",
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('data-error="invalid_grant"');
  });

  it("GET /oauth/callback with no token renders the invalid-request page", async () => {
    const res = await call(event({ method: "GET", path: "/oauth/callback", query: {} }));
    expect(res.statusCode).toBe(400);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain('data-error="invalid_request"');
  });

  it("GET /oauth/callback with an unknown token renders the expired-link page", async () => {
    const res = await call(event({ method: "GET", path: "/oauth/callback", query: { token: "no-such-token" } }));
    expect(res.statusCode).toBe(400);
    expect(res.body).toContain('data-error="invalid_grant"');
  });
});
