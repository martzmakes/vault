# Cost analysis

Update 2026-10-02: `ask_vault` and the generation model were removed; the generation cost terms below no longer apply.

Date: 2026-09-27. Region: us-east-1.

**Confidence**: unit prices for Lambda, Cognito, KMS, S3 Vectors and API Gateway came from AWS pricing pages or the price list API. Bedrock prices could not be read from the rendered pricing table and rely on the price list API and secondary sources. The per-scale totals are one researcher's model and were not adversarially verified. Treat totals as order-of-magnitude.

## Workload

| Input | Value |
|---|---|
| Notes | 10,000 |
| Vault size | 50 MB |
| MCP operations a month | 1,000 |
| Semantic searches a month | 500 |
| Note modifications a month | 100 |

## Personal vault, monthly

| Category | Basis | Estimate |
|---|---|---|
| S3 storage | 50 MB vault plus indexes, under 0.2 GB at $0.023 per GB | under $0.01 |
| S3 requests | A few thousand requests | under $0.01 |
| S3 Files | Not used | $0 |
| S3 Vectors storage | About 30,000 vectors at 512 dimensions, under 0.1 GB at $0.06 per GB | under $0.01 |
| S3 Vectors writes | $0.20 per GB uploaded, 128 KB minimum billed per request | under $0.01 |
| S3 Vectors queries | 500 at $2.50 per million, plus data processed | under $0.01 |
| Lambda | Inside the permanent free tier | $0 |
| Networking | CloudFront inside its free tier, no NAT, no VPC endpoints | $0 |
| API and authentication | Function URLs have no charge; custom OAuth on Lambda | $0 |
| DynamoDB | On-demand, a few hundred requests | under $0.01 |
| SQS | Inside the free tier | $0 |
| Bedrock embeddings | 500 queries plus 100 re-indexed notes, Titan V2 at about $0.02 per million tokens | under $0.01 |
| Bedrock generation | Only when `ask_vault` is called; see below | $0 to about $2 |
| Logging | CloudWatch Logs with 14-day retention, tens of MB | under $0.05 |
| **Total, retrieval only** | | **about $0.05** |
| **Total, every search through `ask_vault`** | 500 Haiku 4.5 calls | **about $2** |

One-time cost to embed the full vault: 50 MB is roughly 12.5 million tokens, about $0.25.

## Three scales

Figures assume SSE-S3 encryption and that idle users keep a full vault at rest.

| Scale | Retrieval only | Generation on every search |
|---|---|---|
| Personal vault | about $0.01 to $0.05 | about $2 |
| 100 active users | about $0.90 | about $212 |
| 1,000 registered, 100 active | about $5.30 | about $224 |

Idle users cost about $3.40 a month in total storage across 900 vaults, which is under half a cent each.

## Hidden minimums

| Charge | Amount | In this design |
|---|---|---|
| NAT gateway | about $33 a month each | Avoided by not using a VPC |
| VPC interface endpoints | about $7 a month each per zone | Avoided |
| KMS customer-managed key | $1 a month per key | Avoided with SSE-S3. Per-tenant keys would cost $1,000 a month at 1,000 tenants. |
| Secrets Manager | $0.40 a month per secret | Avoided with SSM Parameter Store |
| Route 53 hosted zone | $0.50 a month | Avoided by using a subdomain of an existing zone |
| OpenSearch Serverless | Reported at several hundred dollars a month minimum; not verified | Not used |
| AgentCore Gateway tool indexing | $0.02 per 100 tools a month | Not used |
| CloudWatch Logs retention | Grows without limit by default | Retention set to 14 days |
| S3 versioning | Old versions accumulate | Lifecycle rule expires noncurrent versions after 30 days |

## Scale-to-zero conclusion

With no requests, the design pays for storage only: under one cent a month for a personal vault. There is no compute, networking or per-resource charge at idle. The design meets the brief's goal.

## Not priced

- CloudFront and Route 53 query charges, expected to be negligible.
- Data transfer out, expected to be inside the free allowance.
- Magic-link email through SES, a few messages a month.
