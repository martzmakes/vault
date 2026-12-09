# Contributing

Thanks for looking. Vault is maintained by one person in spare time, so small,
focused changes with tests are the ones that get merged.

## Before you start

- For anything larger than a bug fix, open an issue first and say what you want to
  change. It saves you building something that does not fit.
- Security problems go through [`SECURITY.md`](SECURITY.md), not an issue.

## Working on the code

```bash
npm install
npm run check                               # typecheck, unit tests, repository guard
npx vitest run test/app/web.e2e.test.ts     # headless-browser suite
```

Neither needs AWS credentials. `AGENTS.md` describes the layout and the rules the
code follows; they apply to people and to coding agents alike. The ones that matter
most:

- **Tenant isolation is the product.** Every S3 and S3 Vectors call goes through the
  tenant-tagged data role. A change that adds another path to data will not be merged.
- **Cost discipline.** No always-on infrastructure, and no model calls on the server
  beyond embeddings.
- **Tests come with the change.** `src/core` is pure and unit-tested; tools are tested
  against the fakes in `test/mcp/fakes.ts`.
- **No real data, anywhere.** Fixtures use `example.com` and `example.test`. Sample
  notes and screenshots are synthetic.

## Licensing of contributions

Vault is licensed under AGPL-3.0-only. By submitting a change you agree that it is
licensed under the same terms, and that you have the right to submit it. Only add
dependencies with AGPL-compatible licenses (MIT, BSD, Apache-2.0, ISC, MPL-2.0, LGPL,
GPL-3.0).
