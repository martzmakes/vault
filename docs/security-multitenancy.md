# Security and multi-tenancy analysis

Date: 2026-09-27.

## Threats considered

| Threat | Example |
|---|---|
| Path traversal | `read_note("../../other-tenant/vault/secret.md")` |
| Tenant spoofing | A tool argument or header claiming a different tenant |
| Token misuse | A token issued for another service replayed against this one |
| Application bug | A key built from the wrong variable |
| Prompt injection through notes | A note instructing the model to exfiltrate other notes |
| Authorization code theft | A malicious redirect URI |
| Server-side request forgery | A client ID metadata document URL pointing at an internal address |

## Layers

### 1. Identity

- Tenant identity comes only from the `tenant_id` claim of a verified access token.
- Every request checks signature, expiry, issuer and audience. The audience must be this server's canonical URL.
- No tool has a tenant parameter.
- The indexer takes the tenant from the S3 object key in the event, which S3 produced.

### 2. Application

- Paths are normalised, then rejected if they are absolute, contain `..`, contain control characters, or exceed S3 key limits.
- Keys are built by one function: `tenants/{tenantId}/vault/{path}`.
- Tools cannot reach the `index/` prefix.

### 3. IAM

The Lambda roles hold no data permissions. They assume a data role with a session tag. The data role's policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:PutObjectTagging", "s3:AbortMultipartUpload"],
      "Resource": "arn:aws:s3:::BUCKET/tenants/${aws:PrincipalTag/TenantID}/*"
    },
    {
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::BUCKET",
      "Condition": { "StringLike": { "s3:prefix": "tenants/${aws:PrincipalTag/TenantID}/*" } }
    },
    {
      "Effect": "Allow",
      "Action": ["s3vectors:QueryVectors", "s3vectors:GetVectors", "s3vectors:PutVectors", "s3vectors:DeleteVectors"],
      "Resource": "arn:aws:s3vectors:REGION:ACCOUNT:bucket/VECTORS/index/t-${aws:PrincipalTag/TenantID}"
    }
  ]
}
```

The MCP Lambda's session is further narrowed by omitting `PutVectors` and `DeleteVectors`, which only the indexer needs.

Policy variables in S3 Vectors resource ARNs are expected to work but have not been tested. The cross-tenant denial test covers this. The fallback is a tag condition on the index.

### 4. Resource

- One vector index per tenant. Isolation is by ARN. Metadata filtering is used for search features only, never as a security control.
- The bucket blocks public access and enforces TLS.
- Versioning is on, so an erroneous or malicious delete is recoverable.

### 5. Compute, multi-tenant only

Lambda tenant isolation mode gives each tenant its own execution environment, which removes the risk of in-memory state leaking between tenants. It must be set when the function is created, so the multi-tenant release creates new functions.

## How the layers combine

| Failure | What stops it |
|---|---|
| Path validation bug | IAM denies the request |
| Wrong tenant variable in a query | The vector index ARN does not match the session tag |
| Forged tenant in a tool argument | No such argument exists |
| Token from another audience | Audience check |
| Cached index from another tenant in a warm function | Cache keyed by tenant in the POC; tenant isolation mode in multi-tenant |

## Remaining trust anchor

The Lambda chooses the session tag, so token verification code is the point everything rests on. Mitigations:

- The verification module is small, separately tested, and has no dependency on tool code.
- For multi-tenant, credential vending moves to a dedicated function that does nothing else.

## OAuth server controls

- PKCE with S256 is mandatory.
- Every client must be known. A registered client's redirect URI must match a registered value exactly, and a CIMD client's must appear in its document's `redirect_uris`. An unknown client or unmatched redirect URI gets an error response and is never redirected. Registration only accepts https, loopback http, and private-use schemes.
- The authorization code is bound to the `client_id`, `redirect_uri` and `resource` of the request. `/oauth/token` checks all three plus PKCE (`client_id` is required; `redirect_uri` and `resource` must match when sent) and redeems a code once, atomically. The only accepted `resource` (RFC 8707) is `https://${PUBLIC_HOST}/mcp`.
- The pending request id, which appears in the sign-in form and the magic link, is never the code. A fresh code is minted at approval and delivered only through the redirect.
- Client ID metadata document fetches are limited to HTTPS, reject IP literals and localhost in every encoding, cap the response at 64 KB, and time out at 3 seconds.
- Refresh tokens rotate, with a reuse grace window to avoid stranding clients on concurrent retries.
- Issuer identification per RFC 9207.
- Approval is explicit. Without a session, the user signs in by magic link to an allow-listed address; the sign-in page and the email name the client and the redirect host. With a session cookie, the user still sees a consent page naming the client and the redirect host, and approves by POST with a CSRF token bound to the request. The pages cannot be framed.
- The SSO session cookie is not an API credential. It carries audience `https://${PUBLIC_HOST}/sso` and `purpose: "sso"`, and the MCP bearer check rejects it.

## Prompt injection

Notes are untrusted content: any client reading a vault through this server can be
influenced by note content. This matters more once a vault contains clipped web
pages or shared notes. It is a property of the client, and the README states it.

## What the POC implements

| Control | POC | Multi-tenant |
|---|---|---|
| Tenant prefix layout | Yes | Yes |
| Tenant from verified token | Yes | Yes |
| Session-tag scoped credentials | Yes | Yes |
| Per-tenant vector index | Yes | Yes |
| Cross-tenant denial test | Yes | Yes |
| Dedicated credential vending function | No | Yes |
| Lambda tenant isolation mode | No | Yes |
| Per-tenant usage caps | No | Yes |
| Per-tenant KMS keys | No | Optional paid tier |
| Tenant provisioning and deletion | No | Yes |
