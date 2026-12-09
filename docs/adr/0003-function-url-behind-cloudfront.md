# ADR 0003: Lambda Function URL behind CloudFront

Status note 2026-10-02: `ask_vault` was removed (see ADR 0009's status note); the timeout reasoning below now applies to `semantic_search`, `events/subscribe` and cold `search_text` calls.

Status: proposed. Date: 2026-09-27.

## Context

Research produced conflicting hosting recommendations. A tie-break recommended API Gateway HTTP API on the grounds that a Function URL cannot carry bearer tokens behind a custom domain. Two skeptics refuted that reasoning.

## Findings

| Question | API Gateway HTTP API | Function URL behind CloudFront |
|---|---|---|
| Maximum request duration | 30 seconds, not adjustable | The Lambda timeout, up to 15 minutes |
| Bearer token reaches the function | Yes | Yes, with `AuthType NONE`, no origin access control, and the managed `AllViewerExceptHostHeader` origin request policy |
| Built-in token validation | JWT authorizer, asymmetric keys through a JWKS endpoint only | None |
| MCP-compliant 401 with `resource_metadata` | Not possible when the authorizer rejects the request, because the response cannot be customised | Full control, since the function writes the response |
| Custom domain | Native | Through CloudFront |
| Payload limit | 10 MB | 6 MB buffered |
| Cost at 1,000 requests a month | Below one cent | Below one cent |

The refuted claim assumed CloudFront origin access control, which signs requests and overwrites the `Authorization` header. Origin access control is only needed with `AuthType AWS_IAM`.

## Decision

Function URLs with `AuthType NONE` for the MCP and OAuth Lambdas, behind one CloudFront distribution with a custom domain in an existing hosted zone. Caching is disabled. Token validation happens inside the MCP Lambda.

## Consequences

- `ask_vault` is not bound by API Gateway's 30 second ceiling, but it is bound by CloudFront's origin read timeout (see the second amendment).
- The raw Function URL is publicly reachable. This is acceptable because every request is authenticated in the function and the token audience is the custom domain.
- This differs from the HTTP API pattern in the author's earlier MCP servers, so the OAuth handler's event parsing needs adapting. Both use payload format 2.0, which limits the change.
- The 6 MB response limit bounds `read_note` for very large notes. The tool truncates with a notice beyond 1 MB.

## Amendment, 2026-09-30

Function URLs rename `WWW-Authenticate` to `x-amzn-remapped-www-authenticate`. MCP clients read the original header on a 401, so a Lambda@Edge origin-response function renames it back. A CloudFront Function cannot do this because CloudFront Functions are not invoked on viewer-response for status codes of 400 and above. This adds one small edge function with no idle cost.

## Amendment, 2026-09-30: origin read timeout

CloudFront's origin read timeout also caps every request, and it defaults to 30 seconds. Both Function URL origins now set `readTimeout` to 60 seconds, the maximum without a service-quota increase. The MCP Lambda timeout is lowered from 120 to 60 seconds to match, because a longer timeout would only keep the function running after CloudFront has already returned a 504.

`ask_vault` is therefore bounded by CloudFront's 60 seconds, including Bedrock throttling retries. The same bound applies to `events/subscribe`, whose callback verification can take up to 10 seconds, and to a cold `search_text`. Going past 60 seconds needs a CloudFront quota increase, or clients calling the Function URL directly.

## Revisit when

Rate limiting or a web application firewall becomes necessary, which CloudFront can also provide.
