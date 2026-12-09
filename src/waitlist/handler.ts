// Function URL handler for `POST /api/waitlist`, served behind CloudFront at
// `/api/*` (see lib/stack.ts). The marketing page at app/landing/ posts here
// from the same origin — no CORS headers are needed, and a stray `origin`
// header that isn't this host is rejected outright.
//
// Storage is one DynamoDB table (`WAITLIST_TABLE`), two item shapes keyed by
// `pk` only (no sort key):
//   WAITLIST#<email>                    — one row per signup, kept forever
//   RATE#<sha256(ip)>#<hour bucket>      — a 2h-TTL counter for the per-IP
//                                          rate limit, atomically incremented
//
// Deliberately small and DOM-free: just validation, a conditional put, a
// rate-limit counter, and one confirmation email via SESv2.
import { createHash } from "node:crypto";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, PutCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from "aws-lambda";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_EMAIL_LENGTH = 254;
const MAX_SOURCE_LENGTH = 64;
const MAX_USER_AGENT_LENGTH = 256;
const DEFAULT_SOURCE = "landing";

const RATE_LIMIT_PER_HOUR = 5;
const RATE_LIMIT_TTL_SECONDS = 2 * 60 * 60;

export interface WaitlistRecord {
  pk: string;
  email: string;
  createdAt: string;
  source: string;
  userAgent: string;
  ipHash: string;
}

export interface WaitlistStore {
  /** Conditional put keyed on `record.pk`; resolves true the first time a
   * given email is stored, false on every repeat (so the caller can treat a
   * repeat signup as idempotent rather than an error). */
  putIfAbsent(record: WaitlistRecord): Promise<boolean>;
  /** Atomically increments the counter for `<ipHash>#<hourBucket>` (creating
   * it with `ttlSeconds` to live if absent) and returns the count after the
   * increment. */
  incrementRateCounter(ipHash: string, hourBucket: string, ttlSeconds: number): Promise<number>;
}

export interface WaitlistDeps {
  store: WaitlistStore;
  sendEmail: (to: string) => Promise<void>;
  publicHost: string;
}

function json(statusCode: number, body: unknown): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
    body: JSON.stringify(body),
  };
}

function readBody(event: { body?: string | null; isBase64Encoded?: boolean }): string {
  if (!event.body) return "";
  if (event.isBase64Encoded) {
    return Buffer.from(event.body, "base64").toString("utf-8");
  }
  return event.body;
}

function headerValue(headers: Record<string, string | undefined> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

function hourBucket(now: Date): string {
  // ISO date truncated to the hour, e.g. "2026-10-01T20" — stable, sortable,
  // and distinct per clock hour in UTC.
  return now.toISOString().slice(0, 13);
}

/** The viewer's IP: first X-Forwarded-For hop, else the Function URL's sourceIp. */
export function clientIp(event: Pick<APIGatewayProxyEventV2, "headers" | "requestContext">): string {
  const forwarded = headerValue(event.headers, "x-forwarded-for");
  const first = forwarded?.split(",")[0]?.trim();
  return first && first.length > 0 ? first : event.requestContext.http.sourceIp;
}

function hashIp(ip: string): string {
  return createHash("sha256").update(ip).digest("hex");
}

export async function handleRequest(
  event: APIGatewayProxyEventV2,
  deps: WaitlistDeps,
  now: Date = new Date(),
): Promise<APIGatewayProxyStructuredResultV2> {
  const path = event.rawPath || "";
  if (path !== "/api/waitlist") {
    return json(404, { ok: false, error: "not_found" });
  }
  if (event.requestContext.http.method !== "POST") {
    return json(405, { ok: false, error: "method_not_allowed" });
  }

  const origin = headerValue(event.headers, "origin");
  if (origin && origin !== `https://${deps.publicHost}`) {
    return json(403, { ok: false, error: "bad_origin" });
  }

  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(readBody(event) || "{}");
  } catch {
    return json(400, { ok: false, error: "invalid_email" });
  }

  // Honeypot: a real visitor never fills this hidden field in. Answer as if
  // the signup succeeded, but store and send nothing.
  const website = typeof payload.website === "string" ? payload.website.trim() : "";
  if (website.length > 0) {
    return json(200, { ok: true });
  }

  const email = (typeof payload.email === "string" ? payload.email : "").trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_RE.test(email)) {
    return json(400, { ok: false, error: "invalid_email" });
  }

  // Behind CloudFront the Function URL's sourceIp is the edge node, which
  // changes from request to request; the viewer's address is the first
  // X-Forwarded-For entry CloudFront prepends. Fall back to sourceIp when
  // the function is called directly.
  const ipHash = hashIp(clientIp(event));
  const count = await deps.store.incrementRateCounter(ipHash, hourBucket(now), RATE_LIMIT_TTL_SECONDS);
  if (count > RATE_LIMIT_PER_HOUR) {
    return json(429, { ok: false, error: "rate_limited" });
  }

  const rawSource = typeof payload.source === "string" ? payload.source.trim() : "";
  const source = (rawSource || DEFAULT_SOURCE).slice(0, MAX_SOURCE_LENGTH);
  const userAgent = (headerValue(event.headers, "user-agent") ?? "").slice(0, MAX_USER_AGENT_LENGTH);

  const record: WaitlistRecord = {
    pk: `WAITLIST#${email}`,
    email,
    createdAt: now.toISOString(),
    source,
    userAgent,
    ipHash,
  };

  const inserted = await deps.store.putIfAbsent(record);
  if (!inserted) {
    return json(200, { ok: true, already: true });
  }

  try {
    await deps.sendEmail(email);
  } catch (err) {
    console.error("[waitlist] sendEmail failed", err);
  }

  return json(200, { ok: true });
}

// ---------------------------------------------------------------------------
// Default wiring: DynamoDB store + SESv2 confirmation email.
// ---------------------------------------------------------------------------

function defaultStore(): WaitlistStore {
  const tableName = process.env.WAITLIST_TABLE ?? "";
  const client = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  return {
    async putIfAbsent(record) {
      try {
        await client.send(
          new PutCommand({
            TableName: tableName,
            Item: record,
            ConditionExpression: "attribute_not_exists(pk)",
          }),
        );
        return true;
      } catch (err) {
        if ((err as Error)?.name === "ConditionalCheckFailedException") return false;
        throw err;
      }
    },
    async incrementRateCounter(ipHash, bucket, ttlSeconds) {
      const res = await client.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { pk: `RATE#${ipHash}#${bucket}` },
          UpdateExpression: "ADD #count :one SET #ttl = if_not_exists(#ttl, :ttl)",
          ExpressionAttributeNames: { "#count": "count", "#ttl": "ttl" },
          ExpressionAttributeValues: {
            ":one": 1,
            ":ttl": Math.floor(Date.now() / 1000) + ttlSeconds,
          },
          ReturnValues: "UPDATED_NEW",
        }),
      );
      return Number(res.Attributes?.count ?? 1);
    },
  };
}

const ses = new SESv2Client({});

async function sendConfirmationEmail(to: string): Promise<void> {
  const from = process.env.SES_FROM_ADDRESS!;
  const subject = "You're on the Vault waitlist";
  const textBody = [
    "You're on the list.",
    "",
    "Vault is one brain for you and your AI — your notes and files, available to every AI you use.",
    "",
    "We'll email you when it's your turn. Reply to this email any time if you have questions.",
  ].join("\n");
  const htmlBody = `<!doctype html>
<html>
<body style="margin:0;padding:24px 12px;background:#0b1220;font-family:-apple-system,'Segoe UI',sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#111a2e;border:1px solid #1e293b;border-radius:12px;overflow:hidden;color:#f8fafc;">
  <tr><td style="padding:32px 40px">
    <h1 style="font-size:22px;line-height:30px;margin:0 0 12px;color:#f8fafc">You're on the list</h1>
    <p style="font-size:14px;line-height:22px;color:#94a3b8;margin:0 0 12px">Vault is one brain for you and your AI — your notes and files, available to every AI you use.</p>
    <p style="font-size:14px;line-height:22px;color:#94a3b8;margin:0">We'll email you when it's your turn. Reply to this email any time if you have questions.</p>
  </td></tr>
</table>
</body>
</html>`;

  await ses.send(
    new SendEmailCommand({
      FromEmailAddress: from,
      Destination: { ToAddresses: [to] },
      Content: {
        Simple: {
          Subject: { Data: subject, Charset: "UTF-8" },
          Body: {
            Text: { Data: textBody, Charset: "UTF-8" },
            Html: { Data: htmlBody, Charset: "UTF-8" },
          },
        },
      },
    }),
  );
}

let store: WaitlistStore | undefined;

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
  store ??= defaultStore();
  return handleRequest(
    event,
    { store, sendEmail: sendConfirmationEmail, publicHost: process.env.PUBLIC_HOST ?? "" },
    new Date(),
  );
};
