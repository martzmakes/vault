# Documentation

| Document | What it covers |
|---|---|
| [`architecture.md`](architecture.md) | Components, storage layout, every MCP tool, indexing, auth, isolation |
| [`adr/`](adr) | The decisions behind the architecture, one per file |
| [`specs/`](specs) | Design specs for the query layer, web views, discovery, vault layout, import/export and attachments |
| [`security-multitenancy.md`](security-multitenancy.md) | The tenant isolation model, its limits, prompt injection |
| [`deploy.md`](deploy.md) | Prerequisites, deploy, seed, verify, teardown |
| [`deploy-owner-nudge.md`](deploy-owner-nudge.md) | The optional push notification when a note needs the owner |
| [`client-config.md`](client-config.md) | Connecting Claude, Claude Code, ChatGPT and other clients; error codes |
| [`web-app.md`](web-app.md) | The web app's code layout, routes and design notes |
| [`pricing.md`](pricing.md) | The plan table and fair-use rules that `lib/plans.ts` encodes |
| [`cost-analysis.md`](cost-analysis.md) | What a vault costs to run on AWS |
| [`paid-tenants.md`](paid-tenants.md) | Design note (not built) on growing from an allow-list to self-serve tenants |

These were written while the project was private, and some mention working
documents (an implementation plan, a product spec, live verification records) that
are not part of this repository. The design specs (and their file names) use the
milestone labels of that period: M1 is metering and plans, M2 the query layer, web
views and discovery (specs A to C), M3 multiple vaults (spec A) and import/export
(spec B), M4 attachments. Where a document says "the owner", it means whoever
operates the deployment being described.

Examples use `vault.example.com`; substitute your `PUBLIC_HOST`.
