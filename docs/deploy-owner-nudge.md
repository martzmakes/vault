# Deploy plan: owner nudge and the tag-in-URL fix

Status: the code is in `main`; the nudge stays off unless `NUDGE_CONFIG_PARAM` is set at
synth time. Written as the deploy plan for the change that added it.
Design: `docs/adr/0013-owner-nudge.md`. General deploy steps: `docs/deploy.md`.

Nothing here has been run against AWS. Placeholders in angle brackets are yours to fill in;
none of their values belong in the repository.

## What the change does

| Commit | Runtime effect when deployed |
|---|---|
| `fix(indexer)`: tags are no longer read from URLs or link destinations | MCP and indexer Lambdas get new code (both bundle `src/core/obsidian.ts`). Sidecar schema goes from 2 to 3. Takes effect on deploy, with or without the nudge. |
| `feat(indexer)`: owner nudge | Indexer Lambda gets new code that is inert unless `NUDGE_CONFIG_PARAM` is set at synth time. |

## What changes in AWS

Deploying **without** `NUDGE_CONFIG_PARAM` (the default):

- New code for the MCP and indexer functions. Nothing else.

Deploying **with** `NUDGE_CONFIG_PARAM=<parameter name>`, in addition:

- Indexer function: two new environment variables, `NUDGE_CONFIG_PARAM` (the parameter's name, not its value) and `INDEX_QUEUE_URL`.
- Indexer role, new policy statements: read access to that one SSM parameter (the `ssm:GetParameter*` and `ssm:DescribeParameters` actions that `grantRead` issues, on the parameter's ARN only) and `sqs:SendMessage`, `sqs:GetQueueAttributes`, `sqs:GetQueueUrl` on the index queue.
- No new resources: no queue, table, function, role, secret or alarm. The stack does not create the parameter.

Created by hand, outside CloudFormation:

- One SSM `SecureString` parameter (step 2). Encrypted with the account's default SSM key, like the JWT secret.

Created at runtime:

- One item per nudged tenant in the subscriptions table (`TENANT#<id>` / `NUDGE`), removed by TTL a day after the last nudge.
- Short-lived delayed messages on the index queue (at most one per 30 seconds).

## Before you start

1. **Your relay must implement the nudge route** (ADR 0013, "What the relay needs"). Until it does, deploy without `NUDGE_CONFIG_PARAM`: pointing the vault at a route that does not accept the nudge body only produces logged errors.
2. **Deploy from a clean checkout**, not from a working tree that holds other uncommitted work. `npm run deploy` ships whatever is on disk.
3. Review what the deploy will change: `npx cdk diff ObsidianMcpStack --output ./cdk.out-local`.

## Steps

Run from the root of a clean checkout of `main`, with AWS credentials for the deployment account in the environment as `docs/deploy.md` describes.

1. Install and verify locally (no AWS calls):

   ```bash
   npm ci
   npm run typecheck
   npm test
   ```

2. Create the configuration parameter (only when switching the nudge on). Generate the token, register the same value with the relay as its nudge credential, then:

   ```bash
   NUDGE_TOKEN=$(openssl rand -hex 32)
   aws ssm put-parameter --name /obsidian-mcp/nudge --type SecureString \
     --value "{\"url\":\"https://<relay host>/nudge\",\"token\":\"$NUDGE_TOKEN\",\"tenantId\":\"<tenant id>\"}"
   ```

   `<tenant id>` is the owner's tenant UUID (`npm run tenants -- show --email <owner email>`). The parameter must exist before the first matching write; if it does not, the indexer logs one line and carries on.

3. Look at the change set before applying it:

   ```bash
   NUDGE_CONFIG_PARAM=/obsidian-mcp/nudge npx cdk diff ObsidianMcpStack --output ./cdk.out-local
   ```

   Expect exactly: the MCP and indexer functions' code assets, the indexer's two environment variables, and the indexer role's policy. Anything else (a replaced resource, a changed bucket, table or distribution) means the checkout is not what is deployed today: stop.

   A fresh checkout has no `cdk.context.json` (it is git-ignored), so the first synth looks the hosted zone up again. That is a read-only Route 53 call.

4. Deploy:

   ```bash
   NUDGE_CONFIG_PARAM=/obsidian-mcp/nudge npm run deploy
   ```

   **Every later deploy must pass the same variable.** A deploy without it removes the two environment variables and the two grants, and the nudge goes quiet without an error. Putting the export in the shell profile used for deploys, or in an untracked `.env` sourced by hand, avoids that.

5. Optional, once per tenant: drop the bogus URL-fragment tags that are already indexed.

   ```bash
   npm run reindex -- --tenant <tenant id>
   ```

   This queues one message per note; the schema bump makes the indexer reprocess each one. Chunk hashes are unchanged, so no embedding calls are made. Tags stored in vector metadata are only refreshed when a note's content next changes.

## Verify after deploy

Find the indexer's log group once (its name carries a generated suffix):

```bash
aws logs describe-log-groups --log-group-name-prefix ObsidianMcpStack-IndexerFunctionLogs \
  --query 'logGroups[].logGroupName' --output text
```

1. **Regression check, nudge on or off:** `npm run e2e` as in `docs/deploy.md` §5. All criteria pass as before.
2. **Tag fix:** write a note whose body is `[x](https://example.com/#all/abc123)`; after indexing, `list_tags` does not show `all/abc123`. Delete the note.
3. **Positive:** with an MCP client, write `Outbox/_nudge-test.md` with frontmatter `tags: [outbox/queued]`. Within a minute:
   - `aws logs tail <log group> --since 5m --filter-pattern nudge` shows `nudge: sent (leading)`;
   - the relay's log shows one accepted request;
   - the app syncs without being opened (check its own log).
4. **Burst:** write five more such notes within ten seconds. The log shows no second `leading` line and one `nudge: sent (trailing)` about 30 seconds after the first nudge.
5. **Negative:** write `Scratch/_nudge-test.md` with the same tag, and `Outbox/_nudge-test-2.md` with `tags: [outbox/delivered]`. No new `nudge:` line.
6. **Health:** the index queue drains to zero and its dead-letter queue stays empty (`docs/deploy.md` §3 has the command).
7. Delete the test notes.

A `nudge: relay call failed (...)` line with a status code means the vault side works and the relay refused or failed; a `could not read the configuration parameter` or `is not usable` line points at step 2.

## Rollback

From fastest to most complete; each is independent.

1. **Kill switch, no deploy.** Overwrite the parameter with a value the indexer rejects:

   ```bash
   aws ssm put-parameter --name /obsidian-mcp/nudge --type SecureString --overwrite --value '{}'
   ```

   Warm containers pick this up within five minutes. Matching writes then log `is not usable` at most once a minute per container and do nothing else.
2. **Remove the wiring.** `npm run deploy` without `NUDGE_CONFIG_PARAM`. The environment variables and grants go away; the code stays, inert. Then `aws ssm delete-parameter --name /obsidian-mcp/nudge`.
3. **Remove the code.** Check out `main` at the previously deployed commit and `npm run deploy`. The older indexer treats a leftover delayed nudge message as an empty notification and drops it. Notes indexed in the meantime carry sidecar schema 3; the older code sees a schema it does not expect and simply re-indexes each such note the next time it changes or is re-queued (no embedding calls, no data loss).

Nothing needs cleaning up in DynamoDB: the window item expires by TTL.

## Risks

- **The relay contract is unbuilt.** The request shape in ADR 0013 was chosen here; if the relay ends up with a different route or body, `NUDGE_BODY` and `postNudge` in `src/indexer/nudge.ts` are the two places to change.
- **Silent pushes are best effort.** The phone's operating system budgets background pushes and may delay or drop them, especially in low-power mode or after the app was force-quit. The 30-second coalescing keeps the rate low, but do not treat a nudge as delivered.
- **Forgotten variable on a later deploy** (step 4).
- **Schema bump.** After deploy, any note that changes is re-indexed under schema 3 as usual. Only the optional reindex in step 5 touches every note at once; run it when the queue is otherwise quiet.
- **First-time permission path.** The indexer has never read SSM or sent to SQS before. Both grants are covered by a template test, but the first live nudge is the first real exercise; check the log lines in "Verify".
