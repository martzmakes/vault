// Access-token minting/verification for Vault's OAuth server.
//
// Adapted from the author's earlier OAuth server, trimmed to just the
// access-token path this project needs. Adds the `tenant_id` claim so the
// MCP resource server can scope every request to a tenant, and fixes issuer/audience to this
// project's single public host rather than a generic app audience.
import { SSMClient, GetParameterCommand } from "@aws-sdk/client-ssm";
import { SignJWT, jwtVerify } from "jose";

const ssm = new SSMClient({});

// Default scope granted to a freshly-minted token when the caller doesn't
// request a narrower one.
export const DEFAULT_SCOPE = "mcp:read mcp:tools";

// Access tokens are short-lived (1 hour); long-lived sessions are carried by
// the rotating refresh token (see refresh-tokens.ts), not by TTL here.
export const ACCESS_TOKEN_TTL_SECONDS = 60 * 60;

function issuer(): string {
  return `https://${process.env.PUBLIC_HOST}`;
}

function audience(): string {
  return `${issuer()}/mcp`;
}

/** Audience of the browser SSO session cookie. Deliberately different from
 * the MCP audience so the cookie can never be replayed as a bearer token. */
function ssoAudience(): string {
  return `${issuer()}/sso`;
}

/** `purpose` claim carried only by SSO session tokens. */
export const SSO_PURPOSE = "sso";

// Cached signing key. Honors JWT_SECRET_OVERRIDE (used by this task's tests
// and the tests, which inject a fixed secret so no real SSM call is
// made) in preference to fetching JWT_SECRET_NAME from SSM. Re-reads the
// override each call (cheap) so tests can swap it between cases without
// caching a stale key across test files/module instances.
let cachedSsmKey: Uint8Array | null = null;

async function getKey(): Promise<Uint8Array> {
  const override = process.env.JWT_SECRET_OVERRIDE;
  if (override) {
    return new TextEncoder().encode(override);
  }
  if (cachedSsmKey) return cachedSsmKey;
  const name = process.env.JWT_SECRET_NAME;
  if (!name) {
    throw new Error("JWT_SECRET_NAME is not set (and no JWT_SECRET_OVERRIDE)");
  }
  const res = await ssm.send(
    new GetParameterCommand({ Name: name, WithDecryption: true })
  );
  const value = res.Parameter?.Value;
  if (!value) throw new Error("JWT secret not found in SSM");
  cachedSsmKey = new TextEncoder().encode(value);
  return cachedSsmKey;
}

export interface TokenClaims {
  email: string;
  tenantId: string;
  scopes: string[];
  /** The OAuth client the token was issued to (RFC 9068 `client_id`). Omitted for scripts. */
  clientId?: string;
}

export interface VerifiedToken {
  email: string;
  tenantId: string;
  scopes: string[];
  /** null when the token predates the claim. */
  clientId: string | null;
}

export async function mintAccessToken(
  claims: TokenClaims,
  ttlSeconds: number = ACCESS_TOKEN_TTL_SECONDS
): Promise<string> {
  const key = await getKey();
  const scope = claims.scopes.length > 0 ? claims.scopes.join(" ") : DEFAULT_SCOPE;
  return await new SignJWT({
    tenant_id: claims.tenantId,
    scope,
    ...(claims.clientId ? { client_id: claims.clientId } : {}),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(claims.email)
    .setIssuedAt()
    .setIssuer(issuer())
    .setAudience(audience())
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(key);
}

export async function verifyJwt(token: string): Promise<VerifiedToken> {
  const key = await getKey();
  const { payload } = await jwtVerify(token, key, {
    issuer: issuer(),
    audience: audience(),
  });
  // Defence in depth: the audience check above already rejects SSO session
  // tokens; any token that carries a `purpose` claim is not an access token.
  if (payload.purpose !== undefined) {
    throw new Error("JWT is not an access token");
  }
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("JWT missing subject");
  }
  if (typeof payload.tenant_id !== "string" || !payload.tenant_id) {
    throw new Error("JWT missing tenant_id");
  }
  const scopeClaim = typeof payload.scope === "string" ? payload.scope : "";
  const scopes = scopeClaim.split(" ").filter(Boolean);
  const clientId = typeof payload.client_id === "string" && payload.client_id ? payload.client_id : null;
  return { email: payload.sub, tenantId: payload.tenant_id, scopes, clientId };
}

export interface SsoSession {
  email: string;
  tenantId: string;
}

/**
 * Mint the browser SSO session token (the `obsidian_mcp_sso` cookie value).
 * It carries audience `https://${PUBLIC_HOST}/sso` and `purpose: "sso"`, and
 * no scope, so `verifyJwt` (the MCP bearer check) rejects it. It only lets
 * the OAuth server show a consent page without another magic link.
 */
export async function mintSsoToken(session: SsoSession, ttlSeconds: number): Promise<string> {
  const key = await getKey();
  return await new SignJWT({ tenant_id: session.tenantId, purpose: SSO_PURPOSE })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(session.email)
    .setIssuedAt()
    .setIssuer(issuer())
    .setAudience(ssoAudience())
    .setExpirationTime(Math.floor(Date.now() / 1000) + ttlSeconds)
    .sign(key);
}

/** Verify an SSO session token. Rejects MCP access tokens (wrong audience,
 * no `purpose: "sso"`), so a cookie minted before this split is ignored. */
export async function verifySsoToken(token: string): Promise<SsoSession> {
  const key = await getKey();
  const { payload } = await jwtVerify(token, key, {
    issuer: issuer(),
    audience: ssoAudience(),
  });
  if (payload.purpose !== SSO_PURPOSE) {
    throw new Error("JWT is not an SSO session token");
  }
  if (typeof payload.sub !== "string" || !payload.sub) {
    throw new Error("JWT missing subject");
  }
  if (typeof payload.tenant_id !== "string" || !payload.tenant_id) {
    throw new Error("JWT missing tenant_id");
  }
  return { email: payload.sub, tenantId: payload.tenant_id };
}
