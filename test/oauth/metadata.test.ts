import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import type { APIGatewayProxyEventV2 } from "aws-lambda";

process.env.PUBLIC_HOST = "vault.example.test";
process.env.JWT_SECRET_OVERRIDE = "test-secret-do-not-use-in-prod";
process.env.OAUTH_TABLE = "t";
process.env.ALLOWED_EMAILS = "owner@example.com";
process.env.SES_FROM_ADDRESS = "noreply@vault.example.test";

const { handler } = await import("../../src/oauth/handler.js");

const ddbMock = mockClient(DynamoDBDocumentClient);

function makeEvent(overrides: Partial<APIGatewayProxyEventV2> & {
  method: string;
  path: string;
  query?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  const { method, path, query, ...rest } = overrides;
  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: path,
    rawQueryString: query ? new URLSearchParams(query).toString() : "",
    headers: {},
    queryStringParameters: query,
    requestContext: {
      http: { method, path, protocol: "HTTP/1.1", sourceIp: "127.0.0.1", userAgent: "vitest" },
    } as APIGatewayProxyEventV2["requestContext"],
    isBase64Encoded: false,
    ...rest,
  } as APIGatewayProxyEventV2;
}

describe("OAuth discovery documents", () => {
  beforeEach(() => {
    ddbMock.reset();
  });

  it("serves the protected-resource metadata with the exact required fields", async () => {
    const res = await handler(
      makeEvent({ method: "GET", path: "/.well-known/oauth-protected-resource" }),
      {} as never,
      undefined as never
    );
    expect(res).toBeDefined();
    const body = JSON.parse((res as { body: string }).body);
    expect(body).toEqual({
      resource: "https://vault.example.test/mcp",
      authorization_servers: ["https://vault.example.test"],
      scopes_supported: ["mcp:read", "mcp:tools"],
      bearer_methods_supported: ["header"],
    });
  });

  it("serves the path-suffixed protected-resource variant identically", async () => {
    const res = await handler(
      makeEvent({ method: "GET", path: "/.well-known/oauth-protected-resource/mcp" }),
      {} as never,
      undefined as never
    );
    const body = JSON.parse((res as { body: string }).body);
    expect(body).toEqual({
      resource: "https://vault.example.test/mcp",
      authorization_servers: ["https://vault.example.test"],
      scopes_supported: ["mcp:read", "mcp:tools"],
      bearer_methods_supported: ["header"],
    });
  });

  it("serves the authorization-server metadata with the exact required fields", async () => {
    const res = await handler(
      makeEvent({ method: "GET", path: "/.well-known/oauth-authorization-server" }),
      {} as never,
      undefined as never
    );
    const body = JSON.parse((res as { body: string }).body);
    expect(body.issuer).toBe("https://vault.example.test");
    expect(body.authorization_endpoint).toBe("https://vault.example.test/oauth/authorize");
    expect(body.token_endpoint).toBe("https://vault.example.test/oauth/token");
    expect(body.registration_endpoint).toBe("https://vault.example.test/oauth/register");
    expect(body.response_types_supported).toEqual(["code"]);
    expect(body.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
    expect(body.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(body.scopes_supported).toEqual(["mcp:read", "mcp:tools"]);
    expect(body.client_id_metadata_document_supported).toBe(true);
  });
});

describe("GET /oauth/callback (completed magic link)", () => {
  beforeEach(() => {
    ddbMock.reset();
    ddbMock.on(PutCommand).resolves({});
    ddbMock.on(DeleteCommand).resolves({});
  });

  it("redirects to the client's redirect_uri with code, state and iss (RFC 9207)", async () => {
    const magicToken = "magic-token-abc";
    const authCode = "auth-code-xyz";

    ddbMock
      .on(GetCommand, { Key: { pk: `MAGICLINK#${magicToken}`, sk: "MAGICLINK" } })
      .resolves({
        Item: {
          token: magicToken,
          email: "owner@example.com",
          oauthCode: authCode,
          expiresAt: Date.now() + 10 * 60 * 1000,
        },
      });

    ddbMock
      .on(GetCommand, { Key: { pk: `AUTH#${authCode}`, sk: "AUTH" } })
      .resolves({
        Item: {
          authCode,
          clientId: "some-client-id",
          redirectUri: "https://client.example.com/callback",
          codeChallenge: "challenge",
          codeChallengeMethod: "S256",
          state: "the-state-value",
          scope: "mcp:read mcp:tools",
          approved: false,
          expiresAt: Date.now() + 10 * 60 * 1000,
          createdAt: Date.now(),
        },
      });

    const res = await handler(
      makeEvent({
        method: "GET",
        path: "/oauth/callback",
        query: { token: magicToken },
      }),
      {} as never,
      undefined as never
    ) as { statusCode: number; headers: Record<string, string> };

    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location);
    expect(location.origin + location.pathname).toBe("https://client.example.com/callback");
    // A fresh code is minted at approval; the pending request id is never the code.
    const code = location.searchParams.get("code");
    expect(code).toBeTruthy();
    expect(code).not.toBe(authCode);
    expect(location.searchParams.get("state")).toBe("the-state-value");
    expect(location.searchParams.get("iss")).toBe("https://vault.example.test");

    const approvedPut = ddbMock
      .commandCalls(PutCommand)
      .map((c) => c.args[0].input.Item as Record<string, unknown>)
      .find((item) => item.pk === `AUTH#${code}`);
    expect(approvedPut).toMatchObject({ approved: true, email: "owner@example.com", clientId: "some-client-id" });
    const deletedKeys = ddbMock.commandCalls(DeleteCommand).map((c) => (c.args[0].input.Key as { pk: string }).pk);
    expect(deletedKeys).toContain(`AUTH#${authCode}`);
  });
});
