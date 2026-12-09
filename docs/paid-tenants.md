# Path to self-serve tenants

Status: **design note, not built.** First written 2026-09-30; trimmed 2026-12 to match
the code. Nothing in this note exists yet beyond what "What exists today" lists. Plans
and prices are in [`pricing.md`](pricing.md); this note is only about how a deployment
could move from an operator-managed allow-list to people signing themselves up.

## What exists today

- **Sign-in is an allow-list.** `ALLOWED_EMAILS` and `TENANTS` (email to tenant id) are
  read at synth time. The OAuth Lambda checks them at sign-in and the MCP Lambda checks
  the allow-list again on every token. Adding a person means editing `.env` and redeploying
  ([`deploy.md`](deploy.md)).
- **Per-tenant vector indexes are created at synth time**, one `t-<tenant id>` S3 Vectors
  index per entry in `TENANTS` (`lib/stack.ts`).
- **Plans and metering are built.** `lib/plans.ts` holds the entitlements, the
  `TenantsTable` holds one `META` row per tenant plus monthly usage counters, and
  `npm run tenants` sets a tenant's plan. A tenant in `TENANTS` with no `META` row is
  treated as pro and unmetered.
- **Billing is not built.** No payment provider is wired in; the landing page's plans
  lead to a waitlist.

## What self-serve sign-up would need

1. **Provisioning at first sign-in.** Create the tenant's `META` row and its S3 Vectors
   index from a Lambda when an unknown, verified email first signs in, instead of from
   `TENANTS` at synth time. The IAM data role needs no change: its policy already keys
   on `${aws:PrincipalTag/TenantID}`.
2. **Entitlement instead of allow-list.** Keep `ALLOWED_EMAILS` as an operator override,
   and let token verification accept any tenant whose plan is active.
3. **Billing.** A checkout session and a webhook consumer that sets the tenant's plan on
   the `META` row. The secret would live in SSM next to the JWT secret.
4. **Hardening before strangers share a deployment** (from
   [`security-multitenancy.md`](security-multitenancy.md)): move credential vending into
   a dedicated function, run new functions in Lambda tenant isolation mode, and add
   tenant deletion.
