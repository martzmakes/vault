# ADR 0013: Owner nudge through an external push relay

Status: proposed; implemented behind configuration, not deployed. Date: 2026-11-15.

## Context

Agents leave notes for the vault's owner in two folders: `Outbox/` (messages, frontmatter tag `outbox/queued`) and `Reviews/` (questions that need an answer, tag `review/open`). A client app can sync these folders over MCP and show them to the owner. Such an app only learns about a new note when it is opened or when the device grants it a background refresh, so a message can sit unseen for hours.

The goal is that the vault can ask an external push relay, supplied by the operator, to send that app a silent push when such a note appears, so the app syncs by itself. The push must carry nothing private: no note content, no path, no title.

## Findings

Where notes are written (all end in an S3 object under `tenants/<t>/vaults/<v>/vault/`):

- `write_note` and `complete_task`: `VaultStore.write` (`PutObject`).
- `move_note`: `VaultStore.move` (`CopyObject` to the new key, `DeleteObject` on the old).
- `delete_note`: `VaultStore.delete`.
- Imports: the jobs Lambda, `putObject` once per unpacked note (`src/jobs/import.ts`).
- Outside MCP: `scripts/seed-vault.ts`, `scripts/migrate-layout.ts`, and anything else that writes the bucket.

Every one of them produces an S3 `ObjectCreated` or `ObjectRemoved` event, which reaches the indexer through the index queue. The indexer already parses the note (frontmatter and tags), already knows whether the change is `created`, `updated` or `deleted`, already skips redelivered events and schema backfills, and already makes one best-effort outbound call per change (the `note.changed` webhook, ADR 0010).

Where the nudge could be emitted:

| Place | Covers | Cost to a write | Verdict |
|---|---|---|---|
| Inline in the MCP tools after a successful write | Only the MCP tools; imports and scripts are missed. Frontmatter would be parsed a second time in the write path. | A Lambda is frozen once it has answered, so "fire and forget" does not exist there: the call must be awaited, which adds the relay's latency (up to the timeout) to every matching write. | Rejected |
| A second S3 notification, or a DynamoDB stream | Everything | None | Rejected: new infrastructure that would repeat the indexer's parsing and its redelivery handling. |
| The existing `note.changed` webhook, with the relay as subscriber | Everything | None | Rejected: the delivery carries path, title, tags and a 300-character summary to the relay; a subscription takes one prefix and one tag, expires after seven days, and has no coalescing. |
| **The indexer, after it has indexed the note** | Everything | None: it runs after the write has returned | **Chosen** |

The price of the indexer is latency: a nudge follows its write by the index lag, normally a few seconds and under a minute. For a background sync that is acceptable, and it has a useful side effect: when the app syncs, the note is already searchable.

The vault cannot learn device tokens on its own, and should not: device identifiers belong with the relay, not in the notebook's infrastructure. A relay that only forwards a push to a token named by the caller is therefore not enough; it needs the pieces listed under "What the relay needs" below.

## Decision

1. **Emit from the indexer.** After `indexNote` has written the sidecar for a real content change (`created` or `updated`), it calls the nudger (`src/indexer/nudge.ts`). Deletes, redelivered events (`unchanged`) and schema backfills never nudge.
2. **Trigger.** The note's path starts with a watched prefix (default `Outbox/`, `Reviews/`, at the vault root, case-sensitive) and its **frontmatter** tags include a watched tag (default `outbox/queued`, `review/open`). Tags written inline in the body do not count. A note that leaves the state (`outbox/delivered`, `review/answered`) does not nudge, so the app's own answer to a review never echoes back as a push. A note moved into a watched folder arrives as a `created` event at the new key and nudges.
3. **The vault holds no device tokens.** It sends the relay a request that means "wake this owner's devices" and nothing else:

   ```
   POST <url>
   Authorization: Bearer <token>
   Content-Type: application/json

   {"kind":"sync"}
   ```

   The body is a constant. The relay, not the vault, decides the APNs payload and the target devices. Any 2xx is success; the response body is ignored.
4. **Failure handling.** The call has a 3-second timeout, refuses redirects (so the bearer token is never forwarded), and is attempted once. Every failure (configuration unreadable, DynamoDB, SQS, relay non-2xx, timeout) is logged and swallowed: it cannot fail the SQS record, and it cannot affect the write, which returned before the indexer ran. Logs carry the edge (`leading`/`trailing`) and the status code or error name; never the URL, the token, or a note path.
5. **Coalescing: at most one relay call per 30 seconds per tenant.** One item per tenant in the subscriptions table (`TENANT#<id>` / `NUDGE`, TTL one day) holds `windowEnd` and `trailing`; conditional updates make it correct across concurrent indexer containers.
   - A trigger with no open window opens one and sends at once (leading edge).
   - The first trigger inside an open window sets `trailing` and puts one delayed message on the index queue, due at the window's end. Later triggers in that window do nothing.
   - When the delayed message arrives, the indexer opens a new window and sends (trailing edge).

   A burst of any size therefore produces one immediate nudge and one follow-up about 30 seconds later. The follow-up matters: without it, a note written just after the app finished syncing would wait for the next unrelated nudge.
6. **Configuration, off by default.** `NUDGE_CONFIG_PARAM` at synth time names an SSM SecureString. Only then does the stack give the indexer that name, the index queue URL, `ssm:GetParameter` on that one parameter and `sqs:SendMessage` on the index queue. Unset, the stack is unchanged and the nudger is a no-op that builds no clients. The parameter holds JSON:

   ```json
   { "url": "https://relay.example/nudge", "token": "<bearer token>", "tenantId": "<tenant id>" }
   ```

   Optional `prefixes` and `tags` arrays replace the defaults. A value that is not valid JSON, lacks a field, or has a non-`https` URL turns the feature off (logged). The value is cached per container for five minutes, so emptying the parameter is a kill switch that needs no deploy.
7. **Multi-tenant safety.** The configuration names exactly one tenant. A change in any other tenant returns before any DynamoDB, SQS or network call. The tenant id lives in the parameter, not in the template or the repository.

## What the relay needs before this can be switched on

The relay is a separate project that the operator provides. This is the contract the vault side was built against, using APNs as the example. None of it is part of this repository.

1. **A silent push type.** `apns-push-type: background`, `apns-priority: 5`, topic = the app's bundle id, payload such as `{"aps":{"content-available":1},"vault":"sync"}`. No `alert`, `sound` or `badge`. An `apns-collapse-id` and a short expiration are worth adding so a phone that was offline gets one nudge, not a queue of them.
2. **A device registry.** A table of the owner's device tokens (token, APNs environment, last seen), written through an authenticated route such as `PUT /devices`. Tokens that APNs rejects (`410 Unregistered`, `400 BadDeviceToken`) are removed.
3. **A nudge route**, `POST /nudge`, taking the body above, fanning the fixed silent payload out to every registered device, answering 2xx when at least the request was accepted.
4. **Its own credential.** A token valid for `/nudge` only, so the vault's token cannot send alert text or address an arbitrary device.
5. **In the app:** handle the silent notification by running the folder sync.

Without a registry, the only alternative is to keep device tokens in the vault's configuration and have the relay push to each one. That puts device identifiers in the vault and needs a manual update whenever a token rotates; it is not recommended.

## Consequences

- No new AWS resources on the vault side. With the feature on, the indexer gains two environment variables and two narrowly scoped permissions.
- The indexer makes at most one extra DynamoDB update per matching change, and at most one relay call and one SQS message per 30 seconds.
- A nudge trails its write by the index lag. If the index queue is backed up, nudges are late by the same amount.
- Delivery is best effort end to end: a failed relay call is not retried (the next trigger or the follow-up covers it), and the phone's operating system may delay or drop background pushes, more so in low-power mode or when the app was force-quit. The app's existing sync-on-open remains the guarantee.
- The window is per tenant, not per vault: a second vault of the same tenant with the same folder names also nudges. That is at worst one spare silent sync.
- Editing a note that still carries the tag nudges again. The app's sync is idempotent, so this is harmless.
- A later deploy that forgets `NUDGE_CONFIG_PARAM` removes the wiring and silently turns the feature off (`docs/deploy-owner-nudge.md`).
