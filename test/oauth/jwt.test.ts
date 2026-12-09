import { beforeEach, describe, expect, it } from "vitest";
import { SignJWT } from "jose";

process.env.PUBLIC_HOST = "vault.example.test";
process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";

const { mintAccessToken, verifyJwt, mintSsoToken, verifySsoToken, ACCESS_TOKEN_TTL_SECONDS, DEFAULT_SCOPE } =
  await import("../../src/oauth/jwt.js");

describe("mintAccessToken / verifyJwt", () => {
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example.test";
    process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
  });

  it("mints a token that verifies back to the same claims", async () => {
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read", "mcp:tools"],
    });
    const verified = await verifyJwt(token);
    expect(verified.email).toBe("owner@example.com");
    expect(verified.tenantId).toBe("matt");
    expect(verified.scopes).toEqual(["mcp:read", "mcp:tools"]);
  });

  it("defaults to the default scope when none is given", async () => {
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: [],
    });
    const verified = await verifyJwt(token);
    expect(verified.scopes).toEqual(DEFAULT_SCOPE.split(" "));
  });

  it("mints a 1-hour access token by default", () => {
    expect(ACCESS_TOKEN_TTL_SECONDS).toBe(60 * 60);
  });

  it("carries the tenant_id claim in the token payload", async () => {
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read"],
    });
    const payloadB64 = token.split(".")[1];
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
    expect(payload.tenant_id).toBe("matt");
    expect(payload.sub).toBe("owner@example.com");
  });

  it("throws on audience mismatch", async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET_OVERRIDE);
    const wrongAudienceToken = await new SignJWT({ tenant_id: "matt", scope: "mcp:read" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt()
      .setIssuer("https://vault.example.test")
      .setAudience("https://wrong-audience.example.com")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(key);

    await expect(verifyJwt(wrongAudienceToken)).rejects.toThrow();
  });

  it("throws on issuer mismatch", async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET_OVERRIDE);
    const wrongIssuerToken = await new SignJWT({ tenant_id: "matt", scope: "mcp:read" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt()
      .setIssuer("https://someone-else.example.com")
      .setAudience("https://vault.example.test/mcp")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(key);

    await expect(verifyJwt(wrongIssuerToken)).rejects.toThrow();
  });

  it("throws on an expired token", async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET_OVERRIDE);
    const expiredToken = await new SignJWT({ tenant_id: "matt", scope: "mcp:read" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
      .setIssuer("https://vault.example.test")
      .setAudience("https://vault.example.test/mcp")
      .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
      .sign(key);

    await expect(verifyJwt(expiredToken)).rejects.toThrow();
  });

  it("throws on a bad signature", async () => {
    const wrongKey = new TextEncoder().encode("a-completely-different-secret");
    const badSigToken = await new SignJWT({ tenant_id: "matt", scope: "mcp:read" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt()
      .setIssuer("https://vault.example.test")
      .setAudience("https://vault.example.test/mcp")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(wrongKey);

    await expect(verifyJwt(badSigToken)).rejects.toThrow();
  });

  it("throws when tenant_id claim is missing", async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET_OVERRIDE);
    const noTenantToken = await new SignJWT({ scope: "mcp:read" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt()
      .setIssuer("https://vault.example.test")
      .setAudience("https://vault.example.test/mcp")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(key);

    await expect(verifyJwt(noTenantToken)).rejects.toThrow(/tenant_id/);
  });

  it("carries client_id when given and verifies it back", async () => {
    const token = await mintAccessToken({
      email: "owner@example.com",
      tenantId: "matt",
      scopes: ["mcp:read"],
      clientId: "https://vault.example.test/app/oauth-client.json",
    });
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8"));
    expect(payload.client_id).toBe("https://vault.example.test/app/oauth-client.json");
    const verified = await verifyJwt(token);
    expect(verified.clientId).toBe("https://vault.example.test/app/oauth-client.json");
  });

  it("verifies a token minted without client_id (older tokens) with clientId null", async () => {
    const token = await mintAccessToken({ email: "owner@example.com", tenantId: "matt", scopes: ["mcp:read"] });
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8"));
    expect(payload.client_id).toBeUndefined();
    const verified = await verifyJwt(token);
    expect(verified.clientId).toBeNull();
  });
});

describe("SSO session tokens (I6)", () => {
  beforeEach(() => {
    process.env.PUBLIC_HOST = "vault.example.test";
    process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
  });

  it("mints an SSO token with the /sso audience and purpose: sso", async () => {
    const token = await mintSsoToken({ email: "owner@example.com", tenantId: "matt" }, 3600);
    const payload = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf-8"));
    expect(payload.aud).toBe("https://vault.example.test/sso");
    expect(payload.purpose).toBe("sso");
    expect(payload.scope).toBeUndefined();
    expect(await verifySsoToken(token)).toEqual({ email: "owner@example.com", tenantId: "matt" });
  });

  it("verifyJwt (the MCP bearer check) rejects an SSO token (audience mismatch)", async () => {
    const token = await mintSsoToken({ email: "owner@example.com", tenantId: "matt" }, 3600);
    await expect(verifyJwt(token)).rejects.toThrow();
  });

  it("verifyJwt rejects an /mcp-audience token that carries a purpose claim", async () => {
    const key = new TextEncoder().encode(process.env.JWT_SECRET_OVERRIDE);
    const token = await new SignJWT({ tenant_id: "matt", scope: "mcp:read", purpose: "sso" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject("owner@example.com")
      .setIssuedAt()
      .setIssuer("https://vault.example.test")
      .setAudience("https://vault.example.test/mcp")
      .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
      .sign(key);
    await expect(verifyJwt(token)).rejects.toThrow(/not an access token/);
  });

  it("verifySsoToken rejects an MCP access token (so a pre-split cookie is ignored)", async () => {
    const token = await mintAccessToken({ email: "owner@example.com", tenantId: "matt", scopes: [] });
    await expect(verifySsoToken(token)).rejects.toThrow();
  });
});
