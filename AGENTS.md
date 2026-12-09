# Agent and contributor notes (Vault)

These apply to people and to coding agents working in this repository.

## Layout

- `src/core` pure vault parsing, chunking, link resolution (no AWS).
- `src/aws` tenant-scoped S3, S3 Vectors, DynamoDB and Bedrock clients.
- `src/mcp` the MCP server, tools, vault viewer app resource, Lambda entry.
- `src/oauth` the authorization server (magic link, PKCE, dynamic client registration).
- `src/indexer` sidecars, link graph, lexical index and vectors on note change.
- `lib/stack.ts` the one CDK stack; `lib/config.ts` every deployment setting, each
  read from the environment at synth time (`PUBLIC_HOST`, `PARENT_ZONE_NAME`,
  `ALLOWED_EMAILS`, `TENANTS`, `SES_FROM_ADDRESS`, ...), plus the optional public
  links in `lib/site.ts` (`CONTACT_EMAIL`, `SUPPORT_EMAIL`, `REPO_URL`). A
  deployment's values live in a git-ignored `.env` (see `.env.example`), never in
  tracked files, and no page hardcodes one deployment's addresses.
- `sample-vault/` synthetic notes only. Never add real notes here.
- `scripts/` operational scripts (seed, mint, tenants, reindex, e2e, guard).
- `docs/` architecture, ADRs, design specs, security model, deploy and client guides.

## Verify before claiming done

```sh
npm run check            # typecheck, unit tests, repository guard
npx vitest run test/app/web.e2e.test.ts   # headless-browser suite, needs Playwright Chromium
```

## Rules

- License is AGPL-3.0-only (`LICENSE`, `package.json`). Only add dependencies whose
  licenses are AGPL-compatible (MIT, BSD, Apache-2.0, ISC, MPL-2.0, LGPL, GPL-3.0);
  never copy code from an incompatible or unlicensed source.

- Tenant isolation is the product: every S3 and S3 Vectors call goes through the
  tenant-tagged data role. Never add a code path that reads another tenant's prefix.
- No LLM calls on the server beyond embeddings; cost discipline is a design
  invariant (`docs/cost-analysis.md`).
- Never commit `cdk-outputs.json`, `cdk.context.json`, `.env`, real vault content,
  account ids, personal email addresses, or anything from a real tenant. Test
  fixtures use `example.com` and `example.test`; the hash-vector tests in
  `test/mcp/widget-meta.test.ts` and `test/mcp/tools.test.ts` keep the author's
  public host on purpose (the expected hash is derived from it). `npm run guard`
  enforces this: its allow-list in `scripts/check-repository.mjs` names the only
  files that may mention the author's host.
- Screenshots come only from `npm run screenshots`, which photographs the synthetic
  sample vault. Never add a screenshot of a real deployment: the repository guard
  cannot see inside an image.
- Deploy is local (`npm run deploy`) with the operator's own credentials; CI runs
  checks only.
- The vault behind a deployment is its owner's private knowledge base. Agents
  working on this repo never read production tenant data.
