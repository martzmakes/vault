// HTTP adapters between a Lambda Function URL's APIGatewayProxyEventV2
// (payload format 2.0) and the web-standard Request/Response objects the MCP
// SDK's handler.fetch() expects.
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";

const METHODS_WITHOUT_BODY = new Set(["GET", "HEAD"]);

/** Decode a Function URL event's body, honoring `isBase64Encoded`. Returns
 * `undefined` when the event carries no body at all. */
export function decodeEventBody(event: APIGatewayProxyEventV2): string | undefined {
  if (event.body === undefined) return undefined;
  return event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf-8") : event.body;
}

/** Build a web-standard Request from a Lambda Function URL event. Function
 * URL header keys are already lowercased; query string and body pass
 * through as-is (base64 bodies decoded first). */
export function toWebRequest(event: APIGatewayProxyEventV2): Request {
  const publicHost = process.env.PUBLIC_HOST;
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";
  const url = `https://${publicHost}${event.rawPath}${query}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(key, value);
  }

  const method = event.requestContext.http.method;
  const body = decodeEventBody(event);

  const init: RequestInit = { method, headers };
  if (body !== undefined && !METHODS_WITHOUT_BODY.has(method.toUpperCase())) {
    init.body = body;
  }

  return new Request(url, init);
}

function isTextLike(contentType: string): boolean {
  if (contentType === "") return true;
  const lower = contentType.toLowerCase();
  return lower.startsWith("text/") || lower.includes("json") || lower.includes("charset=utf-8");
}

/** Buffer a web-standard Response into a Lambda Function URL result,
 * base64-encoding the body whenever the content type isn't text-like. */
export async function fromWebResponse(res: Response): Promise<APIGatewayProxyResultV2> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key] = value;
  });

  const contentType = res.headers.get("content-type") ?? "";

  if (isTextLike(contentType)) {
    return {
      statusCode: res.status,
      headers,
      body: await res.text(),
      isBase64Encoded: false,
    };
  }

  const buffer = Buffer.from(await res.arrayBuffer());
  return {
    statusCode: res.status,
    headers,
    body: buffer.toString("base64"),
    isBase64Encoded: true,
  };
}
