// Bearer-token auth for the MCP Lambda entry: verifies the JWT
// (verifyJwt) and additionally requires the token's email to appear in the
// ALLOWED_EMAILS allow-list, independent
// of whatever the OAuth server itself already gates at token-mint time.
import type { APIGatewayProxyResultV2 } from "aws-lambda";
import { verifyJwt } from "../oauth/jwt.js";
import type { AuthContext } from "../core/types.js";

const BEARER_PREFIX = "Bearer ";

export class AuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthError";
  }
}

function isAllowedEmail(email: string): boolean {
  const allowed = (process.env.ALLOWED_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  return allowed.includes(email.toLowerCase());
}

/** Extract the bearer token from an `Authorization` header value, or throw
 * `AuthError` if the header is missing, empty, or not the `Bearer` scheme
 * (e.g. `Basic ...`). */
function extractBearerToken(authorization: string | undefined): string {
  if (!authorization) {
    throw new AuthError("missing authorization header");
  }
  if (!authorization.startsWith(BEARER_PREFIX)) {
    throw new AuthError("unsupported authorization scheme");
  }
  const token = authorization.slice(BEARER_PREFIX.length).trim();
  if (!token) {
    throw new AuthError("empty bearer token");
  }
  return token;
}

/** Verify an `Authorization` header value into an `AuthContext`. Throws
 * `AuthError` for a missing/malformed header, a non-Bearer scheme, an
 * invalid/expired/wrong-audience JWT, or an email outside ALLOWED_EMAILS. */
export async function verifyAccessToken(authorization: string | undefined): Promise<AuthContext> {
  const token = extractBearerToken(authorization);

  let verified;
  try {
    verified = await verifyJwt(token);
  } catch (err) {
    throw new AuthError(`invalid token: ${(err as Error).message}`);
  }

  if (!isAllowedEmail(verified.email)) {
    throw new AuthError(`email not allowed: ${verified.email}`);
  }

  return { tenantId: verified.tenantId, subject: verified.email, scopes: verified.scopes, clientId: verified.clientId };
}

/** 401 response per RFC 9728: the WWW-Authenticate challenge points the
 * client at this server's protected-resource metadata document. */
export function unauthorizedResponse(): APIGatewayProxyResultV2 {
  const publicHost = process.env.PUBLIC_HOST;
  return {
    statusCode: 401,
    headers: {
      "Content-Type": "application/json",
      "WWW-Authenticate": `Bearer resource_metadata="https://${publicHost}/.well-known/oauth-protected-resource"`,
    },
    body: JSON.stringify({ error: "unauthorized" }),
  };
}
