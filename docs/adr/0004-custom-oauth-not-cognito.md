# ADR 0004: Custom OAuth server instead of Cognito

Status: **open decision, recommendation below**. Date: 2026-09-27.

## Context

The brief preferred Cognito. MCP clients need to discover the authorization server and obtain a client identity.

## Findings

Confirmed by both skeptics:

- Cognito has no dynamic client registration endpoint and no client ID metadata document support, and none was added through 2026.
- Cognito serves OpenID Connect discovery, which the MCP specification accepts in place of RFC 8414 metadata.
- Claude and ChatGPT both let the user enter a client ID manually, so plain Cognito is workable for one user.

Where the skeptics disagreed:

- One concluded that Cognito with a manually entered client ID is less work than a custom server for a single-user POC.
- The other found reports that Cognito's discovery document omits `code_challenge_methods_supported`, which causes compliant clients to refuse the PKCE flow. These are open client issues, not AWS documentation, so this is unconfirmed.

In-house context:

- The author's earlier MCP servers each run a custom OAuth server on Lambda and DynamoDB. The most recent one already supports client ID metadata documents and has the refresh-rotation fix.
- All of them predate the 2026-07-28 specification revision.

## Options

| | A: adapt the author's existing OAuth handler | B: Cognito with a manual client ID |
|---|---|---|
| Client setup | Paste the URL, no further configuration | Create an app client, paste its ID into each MCP client |
| Proven with Claude | Yes, in production | Reported PKCE discovery problem, unconfirmed |
| Code to own | About one Lambda plus a DynamoDB table | Almost none |
| Tenant claim in token | Direct | Needs a pre-token-generation trigger |
| Multi-tenant onboarding | Works for unknown clients | Needs a registration shim later |
| Idle cost | None | None below 10,000 monthly users |

## Recommendation

Option A. It is proven against the same clients, gives zero-configuration connection, and carries the tenant claim without extra machinery. Option B's main advantage, less code, is offset by the fact that the code already exists.

Required work under option A:

- Issuer validation per RFC 9207.
- Authorization server metadata must advertise `client_id_metadata_document_supported: true` and include `none` in `token_endpoint_auth_methods_supported`. Claude falls back to dynamic client registration if either is missing.
- Keep the SSRF guards on client ID metadata document fetches and exact matching of redirect URIs.
- Store the signing secret in SSM Parameter Store, which avoids the Secrets Manager monthly charge.

## Consequences

- A security-sensitive component is owned rather than managed.
- Dynamic client registration is deprecated in the current specification, so it is not implemented unless a target client needs it.
