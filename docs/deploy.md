# Deploying Vault

This walks through a clean deploy of `ObsidianMcpStack` to your own AWS account
(`us-east-1`), seeding the synthetic sample vault, minting a test token, running the
end-to-end check, and tearing everything down again.

## 0. Before you start

### What you need

- **Node 22 and the AWS CLI v2**, with credentials for the target account (`AWS_PROFILE`,
  or whatever your shell already uses), and the account CDK-bootstrapped in
  `us-east-1` (`npx cdk bootstrap aws://<account>/us-east-1`).
- **Region `us-east-1`.** The stack creates its own ACM certificate for the CloudFront
  distribution, and CloudFront only accepts certificates from `us-east-1`; the stack
  also includes a Lambda@Edge function. `CDK_DEFAULT_REGION` can be set to another
  region, but CloudFront would then reject the certificate. Other regions are not
  supported.
- **An existing Route 53 hosted zone** for a domain you control, in the same account
  (`PARENT_ZONE_NAME`). The stack looks it up, then adds one record for `PUBLIC_HOST`
  (for example `vault.example.com`) and DNS-validates the certificate in it. It does not
  create the zone.
- **SES** able to send from the address in `SES_FROM_ADDRESS` (verify the domain or the
  address as an identity in `us-east-1`). See "SES sandbox" below.
- **Bedrock access to `amazon.titan-embed-text-v2:0`** in `us-east-1`, used for every
  embedding. If your account still requires model access to be granted in the Bedrock
  console, grant it before deploying. Without it the indexer fails (see its log
  group), so new notes do not become searchable; reading and writing notes does not
  need Bedrock.
- **S3 Vectors** in the region. It was available in `us-east-1` when this was written;
  not re-checked for other regions.

### What is not supported

- **Self-serve sign-up and billing.** Sign-in is an allow-list fixed at deploy time (see
  "Adding a person" below). There is no payment integration; the landing page's plans
  lead to a waitlist.
- **Docker, a local folder, or another cloud.** Vault runs only as this CDK stack on AWS.
- **Regions other than `us-east-1`** (above).

### SES sandbox

A new SES account is in the sandbox: it can only send to verified addresses. That is
enough for your own sign-in if you verify your own address. In the sandbox:

- Sign-in links to anyone whose address is not verified in SES are never delivered.
  The page still says "Check your email" and the OAuth Lambda logs
  `sendMagicLinkEmail failed`.
- The waitlist stores signups, but its confirmation email to visitors is not delivered
  (the waitlist Lambda logs `[waitlist] sendEmail failed`).

To let other people sign in, or to send waitlist confirmations, request production
access from the SES console in `us-east-1`.

### Adding a person

Sign-in is an allow-list. Each person needs an entry in both `ALLOWED_EMAILS` and
`TENANTS` in `.env`, then a deploy, because the stack creates each tenant's vector
index from `TENANTS` at synth time:

```bash
uuidgen | tr A-Z a-z            # a new tenant id; never change it after the first deploy
# in .env:
#   ALLOWED_EMAILS=you@example.com,friend@example.com
#   TENANTS=you@example.com=<your id>,friend@example.com=<the new id>
npm run deploy
```

A tenant listed in `TENANTS` with no plan row behaves as `pro` and unmetered. To give
someone a metered plan instead:

```bash
npm run tenants -- set --email friend@example.com --plan free --metered
```

### What it costs to run

[`cost-analysis.md`](cost-analysis.md) estimates a personal vault at a few cents a
month, with no always-on compute. Treat that as order of magnitude: it is a model from
2026-09 built from published unit prices, not a measured bill, and it predates
attachments, the web app and the waitlist. It leaves out the domain and hosted zone you
already pay for. The stack's monthly AWS Budget (`MONTHLY_BUDGET_USD`, default 50)
emails `BUDGET_ALERT_EMAIL` at 80% and 100% of actual spend, once the cost-allocation
tag is active (§5d).

### Names you will see

The project was first called `obsidian-mcp`, and the deployed names keep it: the stack
is `ObsidianMcpStack`, resources are tagged `Project=obsidian-mcp`, and the signing
secret is `/obsidian-mcp/jwt-secret`. Renaming them would replace a live deployment's
resources, so they stay.

### Describe the deployment

Then describe the deployment:

```bash
cp .env.example .env    # then edit it
```

`.env` holds the host, the hosted zone, who may sign in, each address's tenant id,
the SES sender and the budget alert address, and optionally the public contact
address (`CONTACT_EMAIL`), the docs page's support address (`SUPPORT_EMAIL`) and a link
to your source repository (`REPO_URL`) for the pages; each optional link is left off
when unset. It is git-ignored. `cdk.json` and every
npm script load it when it exists, and a synth fails with a clear message if a
required setting is missing. Put `AWS_PROFILE=...` in it too if you use a named
profile for the scripts; the `cdk` CLI itself reads `AWS_PROFILE` from your shell.

All commands below assume you are in the repo root.

## 1. Bootstrap the JWT signing secret

The OAuth and MCP Lambdas share one HS256 secret, stored as an SSM `SecureString` at
`/obsidian-mcp/jwt-secret` (the project's original name; see "Names you will see"). This
only needs to run once per account; it is a no-op if
the parameter already exists.

```bash
./scripts/bootstrap-secret.sh
```

## 2. Deploy the stack

```bash
npm run deploy
```

This runs `cdk deploy --output ./cdk.out-local --require-approval never` and then
cleans up any stray `$TMPDIR/cdk.out*` directories (CDK otherwise leaves a full copy of the
synth output there on every run).
Before synthesizing, `bin/app.ts` also runs `npm run build:web` (alongside the
existing `npm run build:app`), bundling `app/web/*` and the landing page into
`dist/web`; two `BucketDeployment`s then publish that directory to the `WebBucket`
behind CloudFront — one with a one-year immutable `Cache-Control` for the hashed
`app/assets/*`/`assets/*` files, the other with `no-cache` for everything else
(`index.html`, the CIMD JSON, favicons), invalidating `/*` so an `index.html` change
reaches viewers immediately. Watch for the `ObsidianMcpStack` outputs at the end, in
particular:

- `VaultBucketName` — the S3 bucket `seed-vault.ts` uploads into
- `WebBucketName` — the S3 bucket serving the landing page and the `/app/*` SPA
- the CloudFront distribution domain (should resolve to your `PUBLIC_HOST`)
- the SQS queue URL (used in step 3 to confirm indexing has drained)

If deploy fails on the ACM certificate validation or the Route 53 lookup, confirm the
`PARENT_ZONE_NAME` hosted zone is visible to this account/profile before retrying.

## 3. Seed the sample vault

```bash
npm run seed
```

This walks `sample-vault/**` and uploads every file with `PutObject` (content type
inferred from extension) to `s3://<VaultBucketName>/tenants/<tenant id>/vault/**` (the id comes from `TENANTS`; it is an opaque UUID per email). It reads
the bucket name from the `VaultBucketName` CloudFormation output automatically; pass
`--bucket <name>` to skip that lookup (useful if you don't have `cloudformation:Describe*`
on hand, or are re-seeding after a manual bucket lookup).

Uploading the `.md` files triggers `ObjectCreated` events, which queue up for the
indexer. Before running the end-to-end check, confirm the queue has drained:

```bash
aws sqs get-queue-attributes \
  --queue-url <the queue URL from the deploy output> \
  --attribute-names ApproximateNumberOfMessagesVisible ApproximateNumberOfMessagesNotVisible
```

Both should read `0`. If they're stuck non-zero, check the indexer Lambda's
CloudWatch Logs group for errors (a common one: Bedrock model access not yet granted
in this account — see `docs/architecture.md` §13).

## 4. Mint a test token

```bash
export TOKEN=$(npm run -s mint -- --email owner@example.com)
```

`mint-token.ts` reads the SSM secret directly and signs a 1-hour HS256 token with
`sub` = the email, `tenant_id` = the tenant, and `scope: "mcp:read mcp:tools"` —
the exact claim shape the MCP Lambda verifies. Pass `--ttl <seconds>` to mint a
shorter- or longer-lived token.

## 5. Run the end-to-end check

```bash
export MCP_URL="https://$PUBLIC_HOST/mcp"   # your host from .env
npm run e2e
```

`e2e.ts` sends 2026-07-28-envelope JSON-RPC requests and checks ten criteria in
order — discovery capabilities, the tool list, directory listing, note reads
(including a heading-scoped read), the link graph, backlinks, lexical search,
`get_usage`, a write-then-semantic-search round trip (polls up to 90 seconds for the
indexer to catch up), and a delete — printing `[PASS]`/`[FAIL]` per criterion. It
then runs one more check that isn't part of the ten: it mints a second token for a
nonexistent tenant (`ghost`) and confirms `list_directory` comes back as an
access-denied tool error rather than another tenant's data (there is only one real
tenant in this POC, so this is what proves the isolation layers in
`docs/security-multitenancy.md` actually hold, not just that they're written down).

A non-zero exit code means at least one criterion failed; scroll up for the first
`[FAIL]` line.

## 5b. Verify events live (optional)

`events/subscribe` needs a public HTTPS callback, which the main e2e check doesn't
have. `lib/events-probe-stack.ts` is a throwaway second stack that provides one: a
Lambda Function URL that echoes the verification challenge and records every
request it receives (Standard Webhooks headers plus the raw body) in a DynamoDB
table with a one-day TTL. `scripts/e2e-events.ts` subscribes with that URL, then
reads the recorded requests back with the SDK and verifies each signature itself
with the subscription secret, so the probe never holds the secret.

```bash
npm run deploy:probe              # ~1 minute; ObsidianMcpEventsProbeStack
export MCP_URL="https://$PUBLIC_HOST/mcp"   # your host from .env
export TOKEN=$(npm run -s mint -- --email owner@example.com)
npm run e2e:events                # ~2 minutes, dominated by the 45 s silence window
npm run destroy:probe
```

The check covers `events/list`, two rejected subscribes (malformed secret, `http://`
callback), the signed verification handshake, idempotent re-subscribe, a second
subscription with a tag filter that must stay silent, `created`/`updated`/`deleted`
deliveries for a note under `Probe/` (each signature-verified and carrying
`X-MCP-Subscription-Id`), and silence after `events/unsubscribe`. It deletes its
probe notes and subscriptions on the way out, even after a failure.

## 5c. Waitlist

The marketing page posts to `/api/waitlist` (CloudFront → `WaitlistFunction`'s
Function URL), which validates the email, rate-limits by IP, writes a
`WAITLIST#<email>` row to `WaitlistTable`, and sends one confirmation email via
SESv2 from `SES_FROM_ADDRESS`. Repeat signups for the same email are idempotent
(no second email). Read the signups back with:

```bash
npm run waitlist:export > signups.csv
```

This scans `WaitlistTable` for `WAITLIST#` rows (it also holds short-lived `RATE#`
rate-limit counters, which are skipped) and prints `email,createdAt,source` CSV to
stdout; progress goes to stderr so the redirect above produces a clean file.

`WaitlistTable` is created with `RemovalPolicy.RETAIN` — unlike every other table in
this stack, it survives both stack updates and `cdk destroy`, since it holds real
signups rather than regenerable state. A full teardown (§6) leaves it behind; delete
it by hand with the AWS CLI or console if it's genuinely no longer needed.

## 5d. Tenant plans and the cost budget

After the first deploy, make the owner's tenant explicit and durable:

```bash
npm run tenants -- set --email owner@example.com --plan pro --unmetered
```

The `Project` cost-allocation tag must be activated once under Billing → Cost
allocation tags for the Budget to see spend (it appears there up to a day after the
first tagged resource exists), or from the CLI:

```bash
aws ce update-cost-allocation-tags-status \
  --cost-allocation-tags-status TagKey=Project,Status=Active
```

Until then the budget reports $0. The Project tag does not reach Bedrock
on-demand invocation spend (embeddings); the budget guards storage, requests and
Lambda. Bedrock spend is not covered by the budget; watch it in Cost Explorer. (Tagged
application inference profiles would fix that; they are not built.)

After deploying a change that adds or backfills sidecar fields (such as this one),
run `npm run reindex` once per tenant:

```bash
npm run reindex -- --tenant <id>
```

This queues one SQS message per note under that tenant's vault prefix; the indexer's
existing schema-backfill path (§8) reprocesses each one without calling Bedrock,
since chunk hashes are unchanged. It only sends SQS messages — it never writes or
deletes S3 objects — so it's safe to run more than once.

## 5e. Migrating to the per-vault layout

Only for a deployment created before 2026-10-02, when the per-vault key layout
arrived. One-time per tenant, moving a vault onto `tenants/<t>/vaults/<v>/vault/**`. Every step is safe to re-run.

1. Confirm the tenant has a `META` row (every tenant does once §5d has run):

   ```bash
   npm run tenants -- show --tenant <id>
   ```

2. Confirm the index queue has drained, the same check as step 3:

   ```bash
   aws sqs get-queue-attributes --queue-url <the queue URL from the deploy output> \
     --attribute-names ApproximateNumberOfMessagesVisible ApproximateNumberOfMessagesNotVisible
   ```

   Both should read `0` before copying, so nothing is mid-write when the old prefixes
   move.

3. Copy the tenant's objects and vectors onto the new layout:

   ```bash
   npm run migrate-layout -- --tenant <id> --name Main
   ```

   This creates the tenant's `VAULT#` row (named `Main` unless `--name` says
   otherwise; a re-run reuses the existing default or only vault) and makes it the
   default if the tenant has none, copies every object under the old `vault/` and
   `index/` prefixes with `CopyObject` (metadata, and for single-part objects the
   ETag, are preserved, so `source-modified` and sidecar etags stay valid), and
   re-keys every vector that doesn't already carry a `<vaultId>:` prefix, adding
   `vault` to its metadata. `--vault <uuid>` reuses a specific vault id (it must be a
   UUID).

   Re-running it is safe before and after step 4. A note is copied again only when
   its old-layout source was written after the destination's latest version (a write
   that landed on the old layout before the deploy); a destination edited or deleted
   on the new layout is never overwritten or resurrected. Index objects are copied
   only when their destination never existed, and an unprefixed vector whose
   prefixed twin exists is dropped, not written over it: a note copied again is
   re-indexed from its own content by the new indexer instead.

   Keep the window between this step and step 4 short and, if possible, quiet (pause
   scheduled agents that write to the vault): writes keep landing on the old layout
   until the deploy.

4. Deploy the new-layout code, then immediately re-run step 3 and reindex:

   ```bash
   npm run deploy
   npm run migrate-layout -- --tenant <id>
   npm run reindex -- --tenant <id>
   ```

   The copy in step 3 fires `ObjectCreated` events on the new keys, but the indexer
   still running at that point is the old one, whose key regex never matches
   `vaults/<v>/vault/`, so those events are ignored. The post-deploy re-run picks up
   any note written on the old layout between step 3 and the deploy (its copy event
   now reaches the new indexer); the reindex re-queues every note so one copied
   again before the deploy is re-indexed too (a note whose sidecar etag already
   matches is skipped without calling Bedrock).

   Not carried over: a note **deleted or moved** on the old layout between step 3
   and the deploy still exists (at its old path) on the new layout; delete it again
   there. To list them: `aws s3api list-object-versions --bucket <bucket> --prefix
   tenants/<id>/vault/ --query "DeleteMarkers[?IsLatest]"` and compare the times
   with step 3's.

5. Verify against the live tenant with a minted token (step 4 above):
   - `list_vaults` returns the vault, with `defaultVaultId` set to it.
   - `read_note`'s `url` contains `/app/v/<vaultId>/`.
   - `search_text` and `semantic_search` still return the tenant's notes.
   - The web app's vault switcher shows the vault by name.

6. Once verified, remove the old-layout keys:

   ```bash
   npm run migrate-layout -- --tenant <id> --cleanup
   ```

   `--cleanup` copies and re-keys nothing (the new layout is live by now, so a copy
   could overwrite newer writes). It verifies first and deletes nothing unless every
   old note has a destination holding the same bytes or written later than it, and
   every old index object was copied at least once; otherwise it lists the
   offending keys (re-run step 3 for a note written on the old layout after its
   copy). On the versioned bucket the deletes leave delete markers, so the old
   objects stay recoverable as noncurrent versions.

Reconnect every MCP client (Claude, ChatGPT, Claude Code, Muse, etc.) after step 4: a
connector caches its tool list at connect time, so it won't see the new `list_vaults`
and `create_vault` tools until it reconnects.

## 5f. Import/export jobs

Nothing to run by hand: `JobsQueue`, `JobsFunction` and the bucket's CORS and
lifecycle rules all deploy with the rest of the stack in step 2. A few
things worth knowing when something looks stuck:

- The bucket's CORS rule only allows a `PUT` from `https://<publicHost>`
  (`config.publicHost`, the same host the web app is served from), so a
  presigned upload URL only works from the deployed web app or a client
  sending the same origin header; it is not a public CORS allowance.
- `JobsQueueDlq` has no explicit queue name, so CloudFormation gives it the
  usual auto-generated physical name (`<StackName>-JobsQueueDlq<suffix>`,
  visible in the stack's resource list or `aws cloudformation
  describe-stack-resources --logical-resource-id JobsQueueDlq`). A message
  lands there after the jobs Lambda fails the same import or export twice;
  it should stay empty in normal operation, since the handler marks a
  failed job's row `failed` on the first failure rather than waiting on a
  dead message.
- Import and export zips under `imports/` and `exports/` are tagged
  `ephemeral=true` on write, and the bucket's lifecycle rule removes any
  object with that tag after 2 days, whether or not the job that wrote it
  succeeded. There is nothing to clean up by hand.

## 6. Tear down

There's no scripted teardown beyond the CDK stack itself — the POC has no other
persistent resources (SSM parameter, S3 bucket contents, and the waitlist table are
the only things that outlive the stack, by design, so you don't lose the vault, the
waitlist, or have to re-bootstrap the secret on every iteration).

```bash
npx cdk destroy ObsidianMcpStack --output ./cdk.out-local
npm run destroy:probe   # only if you deployed the events probe (§5b)
rm -rf "$TMPDIR"cdk.out* 2>/dev/null || true
```

To also remove the seeded vault content and the signing secret:

```bash
aws s3 rm "s3://<VaultBucketName>/tenants/<tenant id>/" --recursive
aws ssm delete-parameter --name /obsidian-mcp/jwt-secret
```

Leave the secret and bucket in place between iterations if you're just redeploying
code changes — `cdk deploy` is additive and won't touch either.
