// Vault's OAuth 2.1 + PKCE authorization server.
//
// Adapted from an OAuth server the author wrote for an earlier project.
// Implements the minimal OAuth server an MCP client expects for a remote connector (RFC 9728 + RFC 8414
// discovery, RFC 7591 dynamic client registration plus CIMD as an
// alternative, PKCE code flow per RFC 7636, RFC 9207 `iss` on the
// authorization response). Approval is gated by a magic-link sign-in, and
// every issued token carries a `tenant_id` claim (this project supports
// multiple tenants sharing one deployment).
//
// Added for this project: an email allow-list gate (`tenantIdForEmail` + `ALLOWED_EMAILS`), the
// `tenant_id` claim, the fixed `https://${PUBLIC_HOST}/mcp` audience, the
// `iss` query parameter on the authorization-code redirect, and reading
// cookies from `event.cookies` (Function URL / HTTP API payload v2 strips
// the Cookie header and delivers cookies as an array instead).
//
// Endpoints served here:
//   GET  /.well-known/oauth-protected-resource
//   GET  /.well-known/oauth-protected-resource/mcp   (path-suffixed variant)
//   GET  /.well-known/oauth-authorization-server
//   POST /oauth/register
//   GET  /oauth/authorize   (validates client + redirect_uri + resource; shows
//                            a consent page when an SSO session cookie exists,
//                            else the sign-in page: email input -> magic link)
//   POST /oauth/approve     (consent form: CSRF-checked Approve / Deny)
//   POST /oauth/email       (user submits email, server sends magic link)
//   GET  /oauth/callback    (magic-link landing; approves + redirects to client)
//   POST /oauth/token       (PKCE code / refresh_token -> access token)
//
// Authorization security (final review C1):
// - Every client must be known: a DCR-registered client_id whose registered
//   redirect_uris contain the request's redirect_uri exactly, or a CIMD
//   https:// client_id whose document lists it. Anything else is rejected
//   with a JSON error and NEVER redirected.
// - A valid SSO cookie never approves silently. It only skips the magic
//   link: the user still sees a consent page naming the client and the
//   redirect host, and approves with a POST carrying a CSRF token bound to
//   that authorization request.
// - The pending authorization request's id (which appears in forms and the
//   magic link) is not the authorization code. A fresh code is minted at
//   approval and only ever delivered via the redirect to redirect_uri.
// - The code is bound to client_id, redirect_uri and resource; /oauth/token
//   checks all three plus PKCE, and redeems the code at most once.

import { APIGatewayProxyHandlerV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  PutCommand,
  GetCommand,
  DeleteCommand,
  UpdateCommand,
  DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "crypto";
import {
  mintAccessToken,
  mintSsoToken,
  verifySsoToken,
  ACCESS_TOKEN_TTL_SECONDS,
  DEFAULT_SCOPE,
} from "./jwt.js";
import { issueRefreshToken, consumeRefreshToken } from "./refresh-tokens.js";
import { sendMagicLinkEmail } from "./email.js";
import { isClientIdMetadataUrl, resolveClientIdMetadataDocument } from "./cimd.js";
import { tenantIdForEmail } from "../../lib/tenants.js";
import {
  renderConsentPage,
  renderEmailSentPage,
  renderExpiredLinkPage,
  renderInvalidRequestPage,
  renderPrivateVaultPage,
  renderSignInPage,
} from "./pages.js";

const SSO_COOKIE_NAME = "obsidian_mcp_sso";
const SSO_COOKIE_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

// API Gateway HTTP API (payload v2) / Lambda Function URL delivers cookies
// in the `event.cookies` array and STRIPS the Cookie header from
// `event.headers` — so reading headers.cookie always comes up empty.
function cookieValue(cookies: string[] | undefined, name: string): string | null {
  for (const c of cookies ?? []) {
    const eq = c.indexOf("=");
    if (eq <= 0) continue;
    if (c.slice(0, eq).trim() === name) {
      return decodeURIComponent(c.slice(eq + 1).trim());
    }
  }
  return null;
}

function buildSsoCookie(jwt: string): string {
  return [
    `${SSO_COOKIE_NAME}=${encodeURIComponent(jwt)}`,
    `Max-Age=${SSO_COOKIE_TTL_SECONDS}`,
    "Path=/",
    "Secure",
    "HttpOnly",
    "SameSite=Lax",
  ].join("; ");
}

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

function oauthTable(): string {
  return process.env.OAUTH_TABLE!;
}

// A pending authorization request lives long enough for the magic-link
// round trip; an issued (approved) code is short-lived per RFC 6749 §4.1.2.
const AUTH_REQUEST_TTL_SECONDS = 15 * 60;
const AUTH_CODE_TTL_SECONDS = 10 * 60;
// DCR clients: sliding TTL, refreshed on every authorize and refresh grant,
// so a client in active use never expires out from under its tokens.
const CLIENT_TTL_SECONDS = 180 * 24 * 60 * 60;
const MAGIC_LINK_TTL_SECONDS = 15 * 60;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface RegisteredClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: number;
}

interface AuthRequest {
  /** DDB key. For a pending request this is the request id (it appears in
   * the sign-in / consent forms and the magic-link row); once approved, the
   * row is re-keyed under a freshly minted authorization code. */
  authCode: string;
  clientId: string;
  clientName?: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  state?: string;
  scope: string;
  resource?: string;
  /** Per-request CSRF token for the consent form (pending requests only). */
  csrfToken?: string;
  approved: boolean;
  email?: string;
  expiresAt: number;
  createdAt: number;
}

interface MagicLinkToken {
  token: string;
  email: string;
  oauthCode: string;
  expiresAt: number;
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "authorization,content-type",
  "access-control-expose-headers": "location",
};

function json(statusCode: number, body: unknown) {
  return {
    statusCode,
    headers: { "content-type": "application/json", ...CORS_HEADERS },
    body: JSON.stringify(body),
  };
}

function html(statusCode: number, body: string, cookies?: string[]) {
  return {
    statusCode,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      // The consent and sign-in pages must never be framed (clickjacking).
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'",
      "referrer-policy": "no-referrer",
    },
    ...(cookies ? { cookies } : {}),
    body,
  };
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

function randomToken(): string {
  return randomBytes(32).toString("base64url");
}

/** What the user sees as "where the code goes": the host for https, and the
 * scheme plus host for anything else (http://localhost:1234, cursor://…). */
function describeRedirect(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === "https:") return url.host;
    return `${url.protocol}//${url.host}`;
  } catch {
    return redirectUri;
  }
}

/** Registered redirect URIs: https anywhere, http only on loopback (RFC 8252
 * §7.3), private-use schemes for native apps (§7.1), never a fragment or a
 * script/data/file scheme. */
function isAcceptableRedirectUri(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash) return false;
  const scheme = url.protocol;
  if (scheme === "https:") return true;
  if (scheme === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  return !["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:", "ws:", "wss:"].includes(scheme);
}

const LOOPBACK_HOSTNAMES = ["localhost", "127.0.0.1", "[::1]"];

/** RFC 8252 §7.3: a native app's redirect_uri may arrive on an ephemeral
 * loopback port that wasn't known at registration time, so loopback
 * redirect URIs are matched ignoring port. Everything else must match
 * exactly. */
function redirectUriMatches(registered: string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  let requestedUrl: URL;
  try {
    requestedUrl = new URL(requested);
  } catch {
    return false;
  }
  if (requestedUrl.hash) return false;
  for (const candidate of registered) {
    let registeredUrl: URL;
    try {
      registeredUrl = new URL(candidate);
    } catch {
      continue;
    }
    if (registeredUrl.protocol !== "http:") continue;
    if (!LOOPBACK_HOSTNAMES.includes(registeredUrl.hostname)) continue;
    if (
      requestedUrl.protocol === registeredUrl.protocol &&
      requestedUrl.hostname === registeredUrl.hostname &&
      requestedUrl.pathname === registeredUrl.pathname &&
      requestedUrl.search === registeredUrl.search
    ) {
      return true;
    }
  }
  return false;
}

function canonicalResource(): string {
  return `${baseUrl()}/mcp`;
}

function errorJson(code: string, description: string, statusCode = 400) {
  return json(statusCode, { error: code, error_description: description });
}

function parseFormBody(body: string | null): Record<string, string> {
  if (!body) return {};
  const params = new URLSearchParams(body);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) out[k] = v;
  return out;
}

function readBody(event: {
  body?: string | null;
  isBase64Encoded?: boolean;
}): string {
  if (!event.body) return "";
  if (event.isBase64Encoded) {
    return Buffer.from(event.body, "base64").toString("utf-8");
  }
  return event.body;
}

function base64url(buf: Buffer): string {
  return buf
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function validatePkce(verifier: string, challenge: string): boolean {
  const hash = createHash("sha256").update(verifier).digest();
  return base64url(hash) === challenge;
}

function baseUrl(): string {
  return `https://${process.env.PUBLIC_HOST}`;
}

function isAllowedEmail(email: string): boolean {
  if (tenantIdForEmail(email) === null) return false;
  const allowed = (process.env.ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(email.toLowerCase());
}

// ---------------------------------------------------------------------------
// DDB operations — single table (pk/sk/ttl), keyed:
//   CLIENT#<clientId>          / CLIENT      — DCR-registered clients
//   AUTH#<authCode>            / AUTH        — pending/approved authorizations
//   MAGICLINK#<token>          / MAGICLINK   — one-shot magic-link tokens
//   REFRESH#<token>            / META        — refresh tokens (refresh-tokens.ts)
//   CLIENTDOC#<sha256(url)>    / DOC         — cached CIMD documents (cimd.ts)
// ---------------------------------------------------------------------------

async function putClient(c: RegisteredClient): Promise<void> {
  const ttl = Math.floor(Date.now() / 1000) + CLIENT_TTL_SECONDS;
  await ddb.send(
    new PutCommand({
      TableName: oauthTable(),
      Item: { ...c, pk: `CLIENT#${c.clientId}`, sk: "CLIENT", ttl },
    })
  );
}

async function getClient(clientId: string): Promise<RegisteredClient | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: oauthTable(),
      Key: { pk: `CLIENT#${clientId}`, sk: "CLIENT" },
    })
  );
  return (res.Item as RegisteredClient) || null;
}

/** Best-effort: slide a DCR client's TTL forward while it is in use. The
 * condition stops this from creating a stub row for an unknown id. */
async function touchClient(clientId: string): Promise<void> {
  try {
    await ddb.send(
      new UpdateCommand({
        TableName: oauthTable(),
        Key: { pk: `CLIENT#${clientId}`, sk: "CLIENT" },
        UpdateExpression: "SET #ttl = :ttl",
        ConditionExpression: "attribute_exists(pk)",
        ExpressionAttributeNames: { "#ttl": "ttl" },
        ExpressionAttributeValues: { ":ttl": Math.floor(Date.now() / 1000) + CLIENT_TTL_SECONDS },
      })
    );
  } catch (err) {
    console.warn("[oauth] touchClient failed", (err as Error)?.name);
  }
}

async function putAuthRequest(a: AuthRequest): Promise<void> {
  const ttl = Math.floor(a.expiresAt / 1000);
  await ddb.send(
    new PutCommand({
      TableName: oauthTable(),
      // Key attributes go AFTER the spread: a row read back from DynamoDB
      // carries its old pk, which must not override the new key.
      Item: { ...a, pk: `AUTH#${a.authCode}`, sk: "AUTH", ttl },
    })
  );
}

async function getAuthRequest(authCode: string): Promise<AuthRequest | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: oauthTable(),
      Key: { pk: `AUTH#${authCode}`, sk: "AUTH" },
    })
  );
  return (res.Item as AuthRequest) || null;
}

async function deleteAuthRequest(authCode: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: oauthTable(),
      Key: { pk: `AUTH#${authCode}`, sk: "AUTH" },
    })
  );
}

/** Atomically consume an authorization code. Returns false when another
 * redemption already deleted it (the code is single-use). */
async function consumeAuthCode(authCode: string): Promise<boolean> {
  try {
    await ddb.send(
      new DeleteCommand({
        TableName: oauthTable(),
        Key: { pk: `AUTH#${authCode}`, sk: "AUTH" },
        ConditionExpression: "attribute_exists(pk)",
      })
    );
    return true;
  } catch (err) {
    if ((err as Error)?.name === "ConditionalCheckFailedException") return false;
    throw err;
  }
}

/**
 * Approve a pending request for `email`: mint a fresh authorization code,
 * store the approved request under it, and delete the pending row. The
 * pending id (visible in forms and the magic link) is never redeemable.
 */
async function approveAndIssueCode(request: AuthRequest, email: string): Promise<string> {
  const code = randomToken();
  const { csrfToken: _csrf, ...rest } = request;
  await putAuthRequest({
    ...rest,
    authCode: code,
    approved: true,
    email,
    expiresAt: Date.now() + AUTH_CODE_TTL_SECONDS * 1000,
  });
  await deleteAuthRequest(request.authCode);
  return code;
}

async function putMagicLink(m: MagicLinkToken): Promise<void> {
  const ttl = Math.floor(m.expiresAt / 1000);
  await ddb.send(
    new PutCommand({
      TableName: oauthTable(),
      Item: { ...m, pk: `MAGICLINK#${m.token}`, sk: "MAGICLINK", ttl },
    })
  );
}

async function getMagicLink(token: string): Promise<MagicLinkToken | null> {
  const res = await ddb.send(
    new GetCommand({
      TableName: oauthTable(),
      Key: { pk: `MAGICLINK#${token}`, sk: "MAGICLINK" },
    })
  );
  return (res.Item as MagicLinkToken) || null;
}

async function deleteMagicLink(token: string): Promise<void> {
  await ddb.send(
    new DeleteCommand({
      TableName: oauthTable(),
      Key: { pk: `MAGICLINK#${token}`, sk: "MAGICLINK" },
    })
  );
}

// ---------------------------------------------------------------------------
// Discovery (well-known)
// ---------------------------------------------------------------------------

function protectedResourceMetadata(base: string) {
  return {
    resource: `${base}/mcp`,
    authorization_servers: [base],
    scopes_supported: ["mcp:read", "mcp:tools"],
    bearer_methods_supported: ["header"],
  };
}

function authorizationServerMetadata(base: string) {
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mcp:read", "mcp:tools"],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
  };
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async function handleRegister(raw: string) {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    return errorJson("invalid_request", "Invalid JSON body");
  }
  const redirectUris = Array.isArray(body.redirect_uris)
    ? (body.redirect_uris as string[])
    : [];
  if (redirectUris.length === 0) {
    return errorJson(
      "invalid_redirect_uri",
      "At least one redirect_uri is required"
    );
  }
  if (redirectUris.length > 10 || !redirectUris.every(isAcceptableRedirectUri)) {
    return errorJson(
      "invalid_redirect_uri",
      "redirect_uris must be https, http on a loopback host, or a private-use scheme, with no fragment"
    );
  }
  const clientId = randomUUID();
  const clientName =
    typeof body.client_name === "string" && body.client_name
      ? body.client_name.slice(0, 100)
      : `Client ${clientId.slice(0, 8)}`;
  const client: RegisteredClient = {
    clientId,
    clientName,
    redirectUris,
    createdAt: Date.now(),
  };
  await putClient(client);
  return {
    statusCode: 201,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...CORS_HEADERS,
    },
    body: JSON.stringify({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: Math.floor(Date.now() / 1000),
    }),
  };
}

function redirectWithIssuer(
  redirectUri: string,
  authCode: string,
  state: string | undefined,
  extraHeaders?: Record<string, string>,
  cookies?: string[]
) {
  const callback = new URL(redirectUri);
  callback.searchParams.set("code", authCode);
  if (state) callback.searchParams.set("state", state);
  // RFC 9207: identify the issuer on the authorization response so a client
  // talking to multiple authorization servers can tell them apart.
  callback.searchParams.set("iss", baseUrl());
  return {
    statusCode: 302,
    headers: {
      location: callback.toString(),
      "cache-control": "no-store",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
    ...(cookies ? { cookies } : {}),
    body: "",
  };
}

/** RFC 6749 §4.1.2.1 error response to the (already validated) redirect_uri. */
function redirectWithError(redirectUri: string, error: string, state: string | undefined) {
  const callback = new URL(redirectUri);
  callback.searchParams.set("error", error);
  if (state) callback.searchParams.set("state", state);
  callback.searchParams.set("iss", baseUrl());
  return {
    statusCode: 302,
    headers: { location: callback.toString(), "cache-control": "no-store" },
    body: "",
  };
}

/** The allow-listed SSO session carried by the cookie, or null. */
async function ssoSessionFrom(cookies: string[] | undefined): Promise<{ email: string } | null> {
  const ssoJwt = cookieValue(cookies, SSO_COOKIE_NAME);
  if (!ssoJwt) return null;
  try {
    const { email } = await verifySsoToken(ssoJwt);
    return email && isAllowedEmail(email) ? { email } : null;
  } catch {
    return null; // stale / invalid / pre-split cookie
  }
}

async function handleAuthorize(
  params: Record<string, string | undefined>,
  cookies: string[] | undefined
) {
  const {
    client_id,
    redirect_uri,
    response_type,
    code_challenge,
    code_challenge_method,
    state,
    scope,
    resource,
  } = params;

  if (!client_id) return errorJson("invalid_request", "client_id is required");
  if (!redirect_uri)
    return errorJson("invalid_request", "redirect_uri is required");
  if (response_type !== "code")
    return errorJson("unsupported_response_type", "Only code is supported");
  if (!code_challenge)
    return errorJson("invalid_request", "code_challenge is required");
  if (code_challenge_method !== "S256")
    return errorJson("invalid_request", "Only S256 is supported");

  // RFC 8707: this server protects exactly one resource.
  if (resource !== undefined && resource !== canonicalResource()) {
    return errorJson("invalid_target", `resource must be ${canonicalResource()}`);
  }

  // Client + redirect_uri validation. On failure, respond with an error and
  // never redirect: an unverified redirect_uri is exactly what an attacker
  // would supply.
  let clientName: string;
  if (isClientIdMetadataUrl(client_id)) {
    const doc = await resolveClientIdMetadataDocument(ddb, oauthTable(), client_id);
    if (!doc) {
      return errorJson("invalid_client", "Unable to resolve client metadata document");
    }
    if (!redirectUriMatches(doc.redirect_uris, redirect_uri)) {
      return errorJson("invalid_request", "redirect_uri is not registered for this client");
    }
    clientName = (doc.client_name || client_id).slice(0, 100);
  } else {
    const client = await getClient(client_id);
    if (!client) {
      return errorJson("invalid_client", "Unknown client_id; register the client first");
    }
    if (!Array.isArray(client.redirectUris) || !redirectUriMatches(client.redirectUris, redirect_uri)) {
      return errorJson("invalid_request", "redirect_uri is not registered for this client");
    }
    clientName = (client.clientName || client_id).slice(0, 100);
    await touchClient(client_id);
  }

  const requestId = randomToken();
  const authRequest: AuthRequest = {
    authCode: requestId,
    clientId: client_id,
    clientName,
    redirectUri: redirect_uri,
    codeChallenge: code_challenge,
    codeChallengeMethod: code_challenge_method,
    ...(state ? { state } : {}),
    scope: scope || DEFAULT_SCOPE,
    resource: canonicalResource(),
    csrfToken: randomToken(),
    approved: false,
    expiresAt: Date.now() + AUTH_REQUEST_TTL_SECONDS * 1000,
    createdAt: Date.now(),
  };
  await putAuthRequest(authRequest);

  // A valid SSO session skips the magic link but NOT consent: show a page
  // naming the client and where the code will be sent, approved by POST.
  const session = await ssoSessionFrom(cookies);
  if (session) {
    return html(
      200,
      renderConsentPage({
        clientName,
        redirectHost: describeRedirect(redirect_uri),
        email: session.email,
        requestId,
        csrfToken: authRequest.csrfToken!,
      })
    );
  }

  return html(
    200,
    renderSignInPage({ clientName, redirectHost: describeRedirect(redirect_uri), requestId })
  );
}

async function handleApprove(raw: string, cookies: string[] | undefined) {
  const form = parseFormBody(raw);
  const requestId = (form.oauth_code || "").trim();
  const csrf = form.csrf_token || "";
  if (!requestId || !csrf) {
    return html(400, renderInvalidRequestPage({ error: "invalid_request", description: "oauth_code and csrf_token are required" }));
  }
  const request = await getAuthRequest(requestId);
  if (!request || request.approved) {
    return html(400, renderInvalidRequestPage({ error: "invalid_grant", description: "unknown authorization" }));
  }
  if (request.expiresAt < Date.now()) {
    await deleteAuthRequest(requestId);
    return html(400, renderInvalidRequestPage({ error: "invalid_grant", description: "authorization expired" }));
  }
  if (!request.csrfToken || !safeEqual(request.csrfToken, csrf)) {
    return html(403, renderInvalidRequestPage({ error: "access_denied", description: "invalid CSRF token" }));
  }
  const session = await ssoSessionFrom(cookies);
  if (!session) {
    // Session expired between page load and click: fall back to magic link.
    return html(
      200,
      renderSignInPage({
        clientName: request.clientName || request.clientId,
        redirectHost: describeRedirect(request.redirectUri),
        requestId,
      })
    );
  }

  if (form.decision !== "approve") {
    await deleteAuthRequest(requestId);
    return redirectWithError(request.redirectUri, "access_denied", request.state);
  }

  const code = await approveAndIssueCode(request, session.email);
  return redirectWithIssuer(request.redirectUri, code, request.state);
}

async function handleEmail(raw: string) {
  const form = parseFormBody(raw);
  const email = (form.email || "").trim().toLowerCase();
  const oauthCode = (form.oauth_code || form.oauthCode || "").trim();
  if (!email || !EMAIL_RE.test(email)) {
    return html(400, renderInvalidRequestPage({ error: "invalid_request", description: "valid email is required" }));
  }
  if (!oauthCode) {
    return html(400, renderInvalidRequestPage({ error: "invalid_request", description: "oauth_code is required" }));
  }
  const authRequest = await getAuthRequest(oauthCode);
  if (!authRequest || authRequest.approved) {
    return html(400, renderInvalidRequestPage({ error: "invalid_grant", description: "unknown authorization" }));
  }
  if (authRequest.expiresAt < Date.now()) {
    return html(400, renderInvalidRequestPage({ error: "invalid_grant", description: "authorization expired" }));
  }

  if (!isAllowedEmail(email)) {
    return html(403, renderPrivateVaultPage(email));
  }

  const magicToken = randomUUID();
  await putMagicLink({
    token: magicToken,
    email,
    oauthCode,
    expiresAt: Date.now() + MAGIC_LINK_TTL_SECONDS * 1000,
  });

  const verifyUrl = `${baseUrl()}/oauth/callback?token=${encodeURIComponent(magicToken)}`;
  try {
    await sendMagicLinkEmail(email, verifyUrl, {
      clientName: authRequest.clientName || authRequest.clientId,
      redirectHost: describeRedirect(authRequest.redirectUri),
    });
  } catch (err) {
    console.error("sendMagicLinkEmail failed", err);
  }

  return html(200, renderEmailSentPage(email));
}

async function handleCallback(params: Record<string, string | undefined>) {
  const token = params.token;
  if (!token) {
    return html(400, renderInvalidRequestPage({ error: "invalid_request", description: "token is required" }));
  }

  const magicLink = await getMagicLink(token);
  if (!magicLink) return html(400, renderExpiredLinkPage());
  if (magicLink.expiresAt < Date.now()) {
    await deleteMagicLink(token);
    return html(400, renderExpiredLinkPage());
  }

  const authRequest = await getAuthRequest(magicLink.oauthCode);
  if (!authRequest || authRequest.approved) {
    await deleteMagicLink(token);
    return html(400, renderExpiredLinkPage());
  }
  if (authRequest.expiresAt < Date.now()) {
    await deleteMagicLink(token);
    await deleteAuthRequest(magicLink.oauthCode);
    return html(400, renderExpiredLinkPage());
  }
  if (!isAllowedEmail(magicLink.email)) {
    await deleteMagicLink(token);
    return html(403, renderPrivateVaultPage(magicLink.email));
  }

  await deleteMagicLink(token);
  const code = await approveAndIssueCode(authRequest, magicLink.email);

  // The SSO cookie is a session artifact, not an API credential: distinct
  // audience + purpose claim, so the MCP bearer check rejects it (I6).
  const ssoJwt = await mintSsoToken(
    { email: magicLink.email, tenantId: tenantIdForEmail(magicLink.email)! },
    SSO_COOKIE_TTL_SECONDS
  );

  return redirectWithIssuer(
    authRequest.redirectUri,
    code,
    authRequest.state,
    undefined,
    [buildSsoCookie(ssoJwt)]
  );
}

function tokenResponse(accessToken: string, refreshToken: string, scope: string) {
  return {
    statusCode: 200,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...CORS_HEADERS,
    },
    body: JSON.stringify({
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refreshToken,
      scope,
    }),
  };
}

async function handleToken(raw: string, contentType: string) {
  let body: Record<string, string>;
  if (contentType.includes("application/x-www-form-urlencoded")) {
    body = parseFormBody(raw);
  } else {
    try {
      body = JSON.parse(raw || "{}") as Record<string, string>;
    } catch {
      return errorJson("invalid_request", "Invalid request body");
    }
  }
  const { grant_type, code, code_verifier, refresh_token, client_id, redirect_uri, resource } = body;

  if (grant_type === "refresh_token") {
    if (!refresh_token)
      return errorJson("invalid_request", "refresh_token is required");
    const record = await consumeRefreshToken(ddb, oauthTable(), refresh_token);
    if (!record || !record.email) {
      return errorJson(
        "invalid_grant",
        "refresh_token is invalid, expired, or already rotated"
      );
    }
    const tenantId = tenantIdForEmail(record.email);
    if (!tenantId) {
      return errorJson("invalid_grant", "account is no longer authorized");
    }
    if (record.clientId && !isClientIdMetadataUrl(record.clientId)) {
      await touchClient(record.clientId);
    }
    const scope = record.scope || DEFAULT_SCOPE;
    const accessToken = await mintAccessToken({
      email: record.email,
      tenantId,
      scopes: scope.split(" ").filter(Boolean),
      ...(record.clientId ? { clientId: record.clientId } : {}),
    });
    // consumeRefreshToken already minted+persisted the successor (idempotent
    // for concurrent/retried calls) — reuse it, don't issue another.
    return tokenResponse(accessToken, record.rotatedRefreshToken, scope);
  }

  if (grant_type !== "authorization_code") {
    return errorJson(
      "unsupported_grant_type",
      `Unsupported grant_type: ${grant_type}`
    );
  }
  if (!code) return errorJson("invalid_request", "code is required");
  if (!code_verifier)
    return errorJson("invalid_request", "code_verifier is required");

  const authRequest = await getAuthRequest(code);
  // A pending (unapproved) request id is not a code: codes only exist once
  // approved, so both cases are the same invalid_grant.
  if (!authRequest || !authRequest.approved || !authRequest.email)
    return errorJson("invalid_grant", "Invalid or expired authorization code");
  if (authRequest.expiresAt < Date.now()) {
    await deleteAuthRequest(code);
    return errorJson("invalid_grant", "Authorization code has expired");
  }
  // The code is bound to the client, redirect_uri and resource it was
  // issued for (RFC 6749 §4.1.3, RFC 8707 §2.2).
  if (!client_id || client_id !== authRequest.clientId) {
    return errorJson("invalid_grant", "client_id does not match the authorization request");
  }
  if (redirect_uri !== undefined && redirect_uri !== authRequest.redirectUri) {
    return errorJson("invalid_grant", "redirect_uri does not match the authorization request");
  }
  if (
    (resource !== undefined && resource !== canonicalResource()) ||
    (authRequest.resource ?? canonicalResource()) !== canonicalResource()
  ) {
    return errorJson("invalid_target", `resource must be ${canonicalResource()}`);
  }
  if (!validatePkce(code_verifier, authRequest.codeChallenge)) {
    return errorJson("invalid_grant", "PKCE verification failed");
  }

  const tenantId = tenantIdForEmail(authRequest.email);
  if (!tenantId) {
    return errorJson("invalid_grant", "account is no longer authorized");
  }

  // CIMD clients: re-resolve (cache-first) so a revoked/broken doc can't
  // silently keep minting tokens. Mirrors the /oauth/authorize check.
  if (isClientIdMetadataUrl(authRequest.clientId)) {
    const doc = await resolveClientIdMetadataDocument(ddb, oauthTable(), authRequest.clientId);
    if (!doc || !redirectUriMatches(doc.redirect_uris, authRequest.redirectUri)) {
      return errorJson("invalid_client", "Unable to resolve client metadata document");
    }
  }

  // Single-use, atomically: a concurrent second redemption loses the race.
  if (!(await consumeAuthCode(code))) {
    return errorJson("invalid_grant", "Invalid or expired authorization code");
  }

  const accessToken = await mintAccessToken({
    email: authRequest.email,
    tenantId,
    scopes: authRequest.scope.split(" ").filter(Boolean),
    clientId: authRequest.clientId,
  });
  const refreshTokenNew = await issueRefreshToken(
    ddb,
    oauthTable(),
    authRequest.email,
    authRequest.clientId,
    authRequest.scope
  );
  return tokenResponse(accessToken, refreshTokenNew, authRequest.scope);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export const handler: APIGatewayProxyHandlerV2 = async (event) => {
  const method = event.requestContext.http.method;
  const path = event.rawPath || "";
  const headers = event.headers || {};

  if (method === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  try {
    if (
      path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp"
    ) {
      return json(200, protectedResourceMetadata(baseUrl()));
    }
    if (path === "/.well-known/oauth-authorization-server") {
      return json(200, authorizationServerMetadata(baseUrl()));
    }

    if (path === "/oauth/register" && method === "POST") {
      return await handleRegister(readBody(event));
    }

    if (path === "/oauth/authorize" && method === "GET") {
      return await handleAuthorize(event.queryStringParameters || {}, event.cookies);
    }

    if (path === "/oauth/approve" && method === "POST") {
      return await handleApprove(readBody(event), event.cookies);
    }

    if (path === "/oauth/email" && method === "POST") {
      return await handleEmail(readBody(event));
    }

    if (path === "/oauth/callback" && method === "GET") {
      return await handleCallback(event.queryStringParameters || {});
    }

    if (path === "/oauth/token" && method === "POST") {
      const ct = headers["content-type"] || headers["Content-Type"] || "";
      return await handleToken(readBody(event), ct);
    }

    return errorJson("not_found", `Unknown endpoint: ${method} ${path}`, 404);
  } catch (err) {
    console.error("[oauth] handler error", err);
    return errorJson(
      "server_error",
      err instanceof Error ? err.message : String(err),
      500
    );
  }
};
