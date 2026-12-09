# ADR 0007: Tenant isolation through STS session tags

Status: proposed. Date: 2026-09-27.

## Context

The brief requires that security boundaries not depend solely on path validation in application code. The AWS SaaS Lens makes the same point: authentication and authorization are not isolation.

## Findings

- AWS documents a pattern in which a role is assumed with a tenant session tag and a single policy references `${aws:PrincipalTag/TenantID}` in resource ARNs.
- STS calls are free. The account quota is 600 requests a second, and credentials last from 15 minutes to 12 hours.
- S3 Vectors permissions are scoped per index ARN.
- Lambda tenant isolation mode isolates execution environments only. It enforces no data boundary, and it must be chosen when the function is created.
- S3 Access Points are capped at 10,000 per account and region.
- A customer-managed KMS key costs $1 a month each, so per-tenant keys would cost $1,000 a month at 1,000 tenants.

## Decision

- The MCP and indexer Lambda roles have no direct access to vault data or vectors. They may assume the data role and tag the session.
- The data role's policy grants access to `tenants/${aws:PrincipalTag/TenantID}/*` and index `t-${aws:PrincipalTag/TenantID}`.
- The MCP Lambda takes the tenant from the verified token. The indexer takes it from the S3 object key in the event.
- Credentials are cached in memory per tenant until shortly before expiry.
- Encryption uses SSE-S3.
- The POC implements this with one tenant and a test that expects a cross-tenant read to be denied.

Assuming the role directly with `AssumeRole` is chosen over `AssumeRoleWithWebIdentity`, because the latter needs the token issuer registered as an OIDC provider with asymmetric keys.

## Consequences

- A path validation bug produces an access denied error, not a data leak.
- A cold request pays for one STS call. Its latency was not measured against a primary source and is to be measured in the POC.
- A compromised Lambda could assume the data role with any tenant tag, so the token verification code is the trust anchor. Multi-tenant hardening moves credential vending into a separate function with a narrower attack surface.

## Deferred to multi-tenant

- Lambda tenant isolation mode, which requires recreating the function.
- Per-tenant S3 Access Points or S3 Access Grants.
- Per-tenant KMS keys, as a paid tier only.
