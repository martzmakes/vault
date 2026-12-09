# ADR 0002: S3 Vectors for semantic search, one index per tenant

Status: proposed. Date: 2026-09-27.

## Context

The vault produces roughly 10,000 to 60,000 chunks. The brief prefers S3 Vectors and rules out always-on vector stores.

## Findings (verified by two skeptics)

- Generally available in us-east-1, with no minimum or flat charge.
- `PutVectors` on an existing key overwrites it, and `DeleteVectors` deletes by key, so deterministic chunk IDs support incremental updates.
- Writes are immediately queryable.
- `QueryVectors` supports metadata filters. Returning or filtering on metadata needs both `s3vectors:QueryVectors` and `s3vectors:GetVectors`.
- IAM permissions can be scoped to a single index ARN.
- Filterable metadata is capped at 2 KB per vector, total metadata at 40 KB.
- `aws-cdk-lib` has L1 constructs only (`CfnVectorBucket`, `CfnIndex`). L2 constructs exist in third-party packages.
- AWS does not document whether the Lambda runtime's bundled SDK includes the S3 Vectors client.
- AWS-published latency at about 5,000 vectors: p50 82 ms, p95 180 ms.

## Decision

- Use S3 Vectors with Titan Text Embeddings V2 at 512 dimensions and cosine distance.
- One index per tenant, named `t-{tenantId}`. Index count carries no charge, so this costs the same as a shared index.
- Provision with L1 constructs.
- Bundle `@aws-sdk/client-s3vectors` with the function.
- Store `path`, `headingPath` and `tags` as filterable metadata, and the excerpt as non-filterable metadata.

## Alternative considered

Brute-force cosine similarity over a serialized vector file loaded into Lambda memory. At this scale it would be at least as fast and has no service dependency. Rejected because the brief asks to prove the S3 Vectors architecture, the cost difference is below a dollar a month, and the in-memory approach needs the same single-writer index handling as the lexical index. It remains the fallback if S3 Vectors proves unsuitable.

## Consequences

- Dimensions are fixed when the index is created. Changing the embedding model means a new index and a full re-embed.
- No hybrid search in S3 Vectors; hybrid ranking is done in the MCP Lambda by merging lexical and vector results.
