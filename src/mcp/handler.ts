// The MCP Lambda entry point: verifies the bearer token, routes `events/*`
// JSON-RPC methods directly to the events handler, and otherwise hands the
// request to the MCP SDK's stateless HTTP handler (one per tenant, cached
// for the life of the Lambda container), patching `server/discover`/legacy
// `initialize` responses so `capabilities.events` survives (see
// discover-patch.ts).
import { createMcpHandler } from "@modelcontextprotocol/server";
import { SQSClient, SendMessageCommand } from "@aws-sdk/client-sqs";
import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyHandlerV2,
  APIGatewayProxyStructuredResultV2,
} from "aws-lambda";
import { VaultStore } from "../aws/vault-store.js";
import { IndexStore } from "../aws/index-store.js";
import { VectorStore } from "../aws/vectors.js";
import { TenantsStore } from "../aws/tenants-store.js";
import { OAuthClientRegistry } from "../aws/oauth-clients.js";
import { embedTexts } from "../aws/bedrock.js";
import type { AuthContext, JobMessage } from "../core/types.js";
import type { Deps, JobsQueueLike, VaultStores } from "./deps.js";
import { buildServer } from "./server.js";
import { handleEventsMethod, type JsonRpcRequest } from "./events.js";
import { AuthError, unauthorizedResponse, verifyAccessToken } from "./auth.js";
import { decodeEventBody, fromWebResponse, toWebRequest } from "./http.js";
import { patchDiscover } from "./discover-patch.js";

const MCP_PATH = "/mcp";
const BEARER_PREFIX = "Bearer ";

/** Sends `JobMessage`s to the `JobsQueue` SQS queue (`src/jobs/handler.ts` consumes them).
 * `JOBS_QUEUE_URL` is read at enqueue time (not construction time) so a container that never
 * enqueues a job never needs the env var set, and a clear error names it otherwise. */
function createJobsQueue(): JobsQueueLike {
  const client = new SQSClient({});
  return {
    async enqueue(message: JobMessage): Promise<void> {
      const queueUrl = process.env.JOBS_QUEUE_URL;
      if (!queueUrl) throw new Error("JOBS_QUEUE_URL is not set");
      await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: JSON.stringify(message) }));
    },
  };
}

/** Builds the real, AWS-backed Deps for a tenant. */
export function createDeps(tenantId: string): Deps {
  const byVault = new Map<string, VaultStores>();
  return {
    stores(vaultId: string): VaultStores {
      let s = byVault.get(vaultId);
      if (!s) {
        s = { vault: new VaultStore(tenantId, vaultId), index: new IndexStore(tenantId, vaultId), vectors: new VectorStore(tenantId, vaultId) };
        byVault.set(vaultId, s);
      }
      return s;
    },
    tenants: new TenantsStore(),
    clients: new OAuthClientRegistry(),
    embed: (texts: string[]) => embedTexts(texts),
    jobs: createJobsQueue(),
  };
}

type DepsFactory = (tenantId: string) => Deps;

let depsFactory: DepsFactory = createDeps;

type McpHandler = ReturnType<typeof createMcpHandler>;

// One MCP handler (closing over one Deps instance) per tenant, per Lambda
// container -- the factory `createMcpHandler` takes is itself called once
// per request, which is what makes each of those requests stateless.
const mcpHandlersByTenant = new Map<string, McpHandler>();

/** Test seam: swap in a different Deps factory (e.g. one backed by
 * `createFakeDeps`) and drop any handlers already cached under the old one. */
export function setDepsFactory(fn: DepsFactory): void {
  depsFactory = fn;
  mcpHandlersByTenant.clear();
}

function getMcpHandlerForTenant(tenantId: string): McpHandler {
  const existing = mcpHandlersByTenant.get(tenantId);
  if (existing) return existing;

  const deps = depsFactory(tenantId);
  const created = createMcpHandler(
    (requestCtx) => {
      const info = requestCtx.authInfo;
      const extra = (info?.extra ?? {}) as { tenantId?: string; subject?: string; clientId?: string | null };
      const ctx: AuthContext = {
        tenantId: extra.tenantId ?? tenantId,
        subject: extra.subject ?? info?.clientId ?? "",
        scopes: info?.scopes ?? [],
        clientId: extra.clientId ?? null,
      };
      return buildServer(ctx, deps);
    },
    { legacy: "stateless", responseMode: "json" },
  );
  mcpHandlersByTenant.set(tenantId, created);
  return created;
}

function jsonResult(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function extractBearerToken(authorization: string | undefined): string {
  if (!authorization || !authorization.startsWith(BEARER_PREFIX)) return "";
  return authorization.slice(BEARER_PREFIX.length).trim();
}

export const handler: APIGatewayProxyHandlerV2 = async (
  event: APIGatewayProxyEventV2,
): Promise<APIGatewayProxyStructuredResultV2> => {
  try {
    if (event.requestContext.http.method !== "POST") {
      return jsonResult(405, { error: "method not allowed" });
    }
    if (event.rawPath !== MCP_PATH) {
      return jsonResult(404, { error: "not found" });
    }

    const authorization = event.headers?.authorization;

    let ctx: AuthContext;
    try {
      ctx = await verifyAccessToken(authorization);
    } catch (err) {
      if (err instanceof AuthError) {
        return unauthorizedResponse() as APIGatewayProxyStructuredResultV2;
      }
      throw err;
    }

    const rawBody = decodeEventBody(event);
    let parsedBody: unknown;
    if (rawBody !== undefined && rawBody.length > 0) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        return jsonResult(400, { error: "invalid json" });
      }
    }

    const method =
      parsedBody && typeof parsedBody === "object" ? (parsedBody as { method?: unknown }).method : undefined;

    if (typeof method === "string" && method.startsWith("events/")) {
      const rpcResult = await handleEventsMethod(ctx, parsedBody as JsonRpcRequest);
      return jsonResult(200, rpcResult);
    }

    const mcpHandler = getMcpHandlerForTenant(ctx.tenantId);
    const request = toWebRequest(event);

    const response = await mcpHandler.fetch(request, {
      authInfo: {
        token: extractBearerToken(authorization),
        clientId: ctx.clientId ?? ctx.subject,
        scopes: ctx.scopes,
        extra: { tenantId: ctx.tenantId, subject: ctx.subject, clientId: ctx.clientId },
      },
      parsedBody,
    });

    const patched = await patchDiscover(response, parsedBody);
    return (await fromWebResponse(patched)) as APIGatewayProxyStructuredResultV2;
  } catch (err) {
    console.error("obsidian-mcp handler error", err);
    return jsonResult(500, { error: "internal" });
  }
};
