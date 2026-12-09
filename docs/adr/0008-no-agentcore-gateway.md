# ADR 0008: No AgentCore Gateway or Runtime

Status: proposed. Date: 2026-09-27. Based on one researcher's findings; not adversarially verified.

## Findings

- AgentCore Gateway aggregates Lambda functions, APIs and MCP servers into one virtual MCP server, with semantic search across tools. Both features pay off with many tools across many backends.
- Gateway does not implement dynamic client registration or authorization server metadata, so it does not remove the client registration problem described in ADR 0004.
- Pricing is consumption-based. Tool indexing carries a small recurring fee tied to tool count.
- AgentCore Runtime can host an MCP server and, in its current version, scales to zero. That version became generally available in September 2026.
- AgentCore is available in a subset of regions.

## Decision

Implement MCP directly in Lambda. Do not introduce AgentCore.

## Reasoning

The server has eleven tools on one backend. Gateway's aggregation and tool search solve problems this design does not have, and it would add a service without removing the OAuth work.

## Revisit when

- Gateway gains client ID metadata document support or otherwise removes manual client setup.
- The tool surface grows across several backend services.
- Managed per-tool rate limiting and observability across many consumers is needed.
