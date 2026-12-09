import { beforeEach, describe, expect, it } from "vitest";
import { SignJWT } from "jose";

process.env.PUBLIC_HOST = "vault.example.test";
process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
process.env.ALLOWED_EMAILS = "owner@example.com";

const { mintAccessToken, mintSsoToken } = await import("../../src/oauth/jwt.js");
const { AuthError, unauthorizedResponse, verifyAccessToken } = await import("../../src/mcp/auth.js");

describe("verifyAccessToken", () => {
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example.test";
    process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
    process.env.ALLOWED_EMAILS = "owner@example.com";
  });

  it("yields the AuthContext for a valid token", async () => {
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read", "mcp:tools"],
    });
    const ctx = await verifyAccessToken(`Bearer ${token}`);
    expect(ctx).toEqual({
      tenantId: "matt",
      subject: "owner@example.com",
      scopes: ["mcp:read", "mcp:tools"],
      clientId: null,
    });
  });

  it("passes the token's client_id through as clientId", async () => {
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read"],
      clientId: "abc-client",
    });
    const ctx = await verifyAccessToken(`Bearer ${token}`);
    expect(ctx.clientId).toBe("abc-client");
  });

  it("throws AuthError when the Authorization header is missing", async () => {
    await expect(verifyAccessToken(undefined)).rejects.toThrow(AuthError);
  });

  it("throws AuthError for a Basic scheme header", async () => {
    await expect(verifyAccessToken("Basic dXNlcjpwYXNz")).rejects.toThrow(AuthError);
  });

  it("throws AuthError for an expired token", async () => {
    const token = await mintAccessToken(
      { email: "owner@example.com", tenantId: "matt", scopes: ["mcp:read"] },
      -10,
    );
    await expect(verifyAccessToken(`Bearer ${token}`)).rejects.toThrow(AuthError);
  });

  it("throws AuthError for a wrong-audience token", async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET_OVERRIDE);
    const token = await new SignJWT({ tenant_id: "matt", scope: "mcp:read" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt()
      .setIssuer("https://vault.example.test")
      .setAudience("https://vault.example.test/wrong-audience")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(key);
    await expect(verifyAccessToken(`Bearer ${token}`)).rejects.toThrow(AuthError);
  });

  it("throws AuthError when the email is not in ALLOWED_EMAILS", async () => {
    process.env.ALLOWED_EMAILS = "someone-else@example.com";
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read"],
    });
    await expect(verifyAccessToken(`Bearer ${token}`)).rejects.toThrow(AuthError);
  });

  it("throws AuthError for the SSO session cookie value (I6)", async () => {
    const sso = await mintSsoToken({ email: "owner@example.com", tenantId: "matt" }, 30 * 24 * 3600);
    await expect(verifyAccessToken(`Bearer ${sso}`)).rejects.toThrow(AuthError);
  });

  it("is case-insensitive when checking ALLOWED_EMAILS", async () => {
    process.env.ALLOWED_EMAILS = "Owner@Example.com";
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read"],
    });
    const ctx = await verifyAccessToken(`Bearer ${token}`);
    expect(ctx.subject).toBe("owner@example.com");
  });
});

describe("unauthorizedResponse", () => {
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example.test";
  });

  it("carries the exact 401 shape and WWW-Authenticate header", () => {
    const res = unauthorizedResponse();
    expect(res).toEqual({
      statusCode: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate":
          'Bearer resource_metadata="https://vault.example.test/.well-known/oauth-protected-resource"',
      },
      body: JSON.stringify({ error: "unauthorized" }),
    });
  });
});
