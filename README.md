# Vault

One Markdown notebook your AI clients share. Claude, ChatGPT and Codex read and write
the same notes, so what one agent files, the next one finds, and you can open it in a
browser too.

Vault is a serverless, scale-to-zero [MCP](https://modelcontextprotocol.io) server on
AWS. Notes are plain Markdown files in S3, and any MCP client that supports remote
servers with OAuth can connect.

**Hosted or self-hosted.** The author runs a hosted Vault at
[vault.martzmakes.com](https://vault.martzmakes.com); it is waitlist-only and billing is
not live. This repository is the code behind it, and you can deploy it in your own AWS
account: see [Run your own](#run-your-own).

![A note in the Vault web app, with backlinks and related notes](docs/screenshots/app-note.png)

## What it does

- **One notebook, many clients.** A remote MCP endpoint with OAuth 2.1 (PKCE, dynamic
  client registration, magic-link sign-in). No API keys to paste.
- **Plain files.** Folders of `.md` notes with frontmatter, `#tags`, `[[wikilinks]]`
  and checkbox tasks, in the layout Obsidian uses. Import a vault as a zip; export
  everything as a zip at any time.
- **Built for agents that write.** `append_note` adds to a log without resending it
  and survives two agents appending at once. `edit_note` replaces one exact passage.
  Every write is etag-guarded and records which client made it.
- **Find things.** Keyword and phrase search, semantic search, backlinks, related
  notes, tags and open tasks across the vault.
- **A human side.** A web app to browse, search and edit, and a viewer that opens
  inside Claude and ChatGPT and follows edits as agents make them.
- **Tenant isolation in IAM**, not only in code: each request assumes a role scoped to
  one tenant's prefix. See [`docs/security-multitenancy.md`](docs/security-multitenancy.md).
- **Costs cents when idle.** Lambda, S3, S3 Vectors and DynamoDB on demand; no VPC,
  no always-on compute. See [`docs/cost-analysis.md`](docs/cost-analysis.md).

## What it does not do

- **No live sync with the Obsidian app.** Compatibility is the file format plus zip
  import and export. Obsidian plugins do not run on the server.
- **No end-to-end encryption.** The server reads your notes to index and serve them.
  They are encrypted at rest by S3, and that is all.
- **Self-hosting means AWS.** There is no Docker or local-folder mode. You need an
  AWS account in `us-east-1`, a domain in Route 53, SES and Bedrock access.
- **It is one person's project**, pre-1.0. Tool names and storage layout can still
  change.

Notes become model input the moment a client reads them, so treat anything clipped
from the web as untrusted. See "Prompt injection" in the security document.

## Run your own

The [deploy guide](docs/deploy.md) lists what you need first (and what is not
supported), then walks through it. In short:

```bash
npm install
cp .env.example .env            # your host, hosted zone, sign-in email, SES sender
./scripts/bootstrap-secret.sh   # one-time: the JWT signing secret in SSM
npm run deploy
npm run seed                    # optional: load the synthetic sample vault
```

Sign-in is an allow-list: each person needs an `ALLOWED_EMAILS` and `TENANTS` entry and
a redeploy. [`docs/client-config.md`](docs/client-config.md) shows how to connect
Claude, Claude Code, ChatGPT and others once it is up.

To check a deployment from the command line:

```bash
set -a; source .env; set +a
export TOKEN=$(npm run -s mint -- --email you@example.com)
curl -s "https://$PUBLIC_HOST/mcp" \
  -H "Content-Type: application/json" -H "Accept: application/json" \
  -H "Authorization: Bearer $TOKEN" -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: tools/call" -H "Mcp-Name: semantic_search" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"semantic_search","arguments":{"query":"What finish does Dez use on woodworking projects?"},"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}}}}' \
  | jq -r '.result.structuredContent'
```

With the sample vault loaded, expect chunks from `Resources/Finishing.md`.
`npm run e2e` runs the full scripted check, including a cross-tenant denial test.

## Status

Pre-1.0 and in daily use by its author. Not built yet:

- **Billing.** Plans and metering exist (`lib/plans.ts`); no payment integration.
- **Self-serve sign-up.** Sign-in is an operator-managed allow-list.
- **Restore.** Notes are in a versioned bucket, but there is no restore tool.
- **Audit log.** Each write records which client made it; there is no audit log to browse.
- **Per-client permissions.** Every connected client can call every tool.

## What's here

| Path | What |
|---|---|
| `src/core` | Pure TypeScript vault parsing, chunking, link resolution and partial edits. No AWS calls. |
| `src/aws` | Tenant-scoped S3, S3 Vectors, DynamoDB and Bedrock clients |
| `src/mcp` | The MCP server, its tools, the in-chat viewer resource and the Lambda entry point |
| `src/oauth` | The authorization server (magic link, PKCE, dynamic client registration) |
| `src/indexer` | Keeps sidecars, the link graph, the lexical index and vectors current as notes change |
| `src/jobs` | Zip import and export |
| `app/` | The web app, the in-chat viewer, the landing page and the public docs page |
| `lib/stack.ts` | The one CDK stack: buckets, S3 Vectors indexes, DynamoDB tables, Lambdas, CloudFront |
| `sample-vault/` | About 25 synthetic notes used by the demo, the tests and the screenshots |
| `scripts/` | Operational scripts: seed, mint, tenants, reindex, e2e, screenshots, the repository guard |
| `docs/` | Architecture, ADRs, design specs, security model, deploy and client guides |

Start with [`docs/architecture.md`](docs/architecture.md); the decisions behind it are
in [`docs/adr/`](docs/adr).

## The sample vault

`sample-vault/` is a fictional life invented for this project: Dez, a hobbyist
woodworker who runs Cedar and Dice, a monthly board-game club out of a garage shop.
No real people, places or personal data. It is small on purpose, with over 100
wikilinks (aliases, heading links, an embed, an attachment) so every tool has
something to do. `scripts/bench-index.ts` generates 10,000 synthetic notes in memory
when you want to measure index size and load time instead.

Every screenshot in `docs/screenshots/` comes from this vault (`npm run screenshots`).

## Development

```bash
npm install
npm run check                                  # typecheck, unit tests, repository guard
npx vitest run test/app/web.e2e.test.ts        # headless-browser suite (needs Playwright Chromium)
```

No AWS credentials are needed for either. Contributions are welcome under the terms in
[`CONTRIBUTING.md`](CONTRIBUTING.md): changes are licensed AGPL-3.0-only, and anything
larger than a bug fix starts as an issue. Security reports go through
[`SECURITY.md`](SECURITY.md), not an issue.

## License

Copyright (C) 2026 Matt Martz.

Vault is free software: you can redistribute it and/or modify it under the terms of the
GNU Affero General Public License, version 3 only, as published by the Free Software
Foundation (`AGPL-3.0-only`). See [`LICENSE`](LICENSE) for the full text.

In short: you may self-host, modify and redistribute Vault. If you run a modified version
as a network service, section 13 requires you to offer its users the corresponding source
code. This program is distributed WITHOUT ANY WARRANTY; see the license for details.

Third-party dependencies keep their own licenses (Apache-2.0 and MIT for every direct
runtime dependency).

Vault is not affiliated with Obsidian. "Obsidian" is a trademark of its owner.
