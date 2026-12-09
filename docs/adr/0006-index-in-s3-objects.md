# ADR 0006: Lexical index and link graph as S3 objects

Status: proposed. Date: 2026-09-27.

## Context

Backlinks, tags, aliases, headings and text search must work without a database server.

## Options

| Option | Assessment |
|---|---|
| Per-note sidecars only | Simple writes, but backlinks need every sidecar read on each query |
| Single consolidated index object | Fast queries after one load, needs write coordination |
| Sidecars plus consolidated objects | Sidecars are the source of truth, consolidated objects are rebuildable |
| DynamoDB on-demand | Serverless and cheap, fine-grained updates, but adds a second data store and its own tenant isolation rules |

## Decision

Sidecars plus two consolidated objects per tenant:

- `index/notes/{id}.json`: one sidecar per note, written only by the indexer.
- `index/graph.json.gz`: path, title, aliases, tags, headings and outgoing links for every note.
- `index/lexical.json.gz`: serialized MiniSearch index over title, aliases, tags, headings and body.

The indexer updates the consolidated objects with `If-Match` and retries on HTTP 412. The MCP Lambda loads them on first use, keeps them in memory, and reloads when the object's ETag changes.

Backlinks are computed by inverting outgoing links at load time. Exact phrase search uses the lexical index to find candidates and then confirms the phrase against note content.

## Consequences

- Every index write rewrites the whole consolidated object. At 100 modifications a month this is negligible.
- Consolidated objects can always be rebuilt from sidecars, and sidecars from notes.
- Query latency after a cold start includes one index download.

## Unverified

Index size and load time at 10,000 notes were extrapolated, not measured. The POC measures them with a generated vault.

## Revisit when

The gzipped lexical index exceeds about 50 MB, cold load exceeds 3 seconds, or write volume makes whole-object rewrites contend. The next steps are sharding by top-level folder, then DynamoDB.
