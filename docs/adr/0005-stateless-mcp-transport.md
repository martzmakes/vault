# ADR 0005: Stateless MCP over HTTP, targeting revision 2026-07-28

Status: proposed. Date: 2026-09-27.

## Findings (verified by two skeptics)

- The current MCP specification revision is 2026-07-28.
- It removed protocol-level sessions and the initialize handshake.
- A server that answers each POST with a single JSON response and opens no event stream is compliant.
- `server/discover` is a mandatory method in this revision, and requests carry `MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers.
- Claude and ChatGPT both connect to servers offering client ID metadata documents and PKCE without dynamic client registration.
- A reported case shows ChatGPT failing outright against a server without `server/discover`, while Claude Code fell back to the legacy handshake. This comes from a public issue report, not vendor documentation.
- A reported case shows servers bundling an older SDK rejecting clients that send the new protocol version header.

## Decision

- One `POST /mcp` handler, a fresh server instance per invocation, JSON responses only.
- Pin the official TypeScript SDK to a release that implements 2026-07-28.
- Keep the legacy initialize path if the SDK provides it, for older clients. Do not build it by hand.
- No session table.

## Consequences

- No server-initiated messages or progress streaming. None of the eleven tools needs them.
- The design fits Lambda's request model with no connection state.
- The first implementation task is a connection smoke test from Claude and ChatGPT with a single trivial tool, before any vault logic is built.
