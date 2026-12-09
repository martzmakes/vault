# M3 Spec A: Multi-vault layout, vault registry, owner migration, source timestamps

Status: designed 2026-10-02 and built. Spec B (zip import/export jobs) follows and
builds on this layout.

## Goal

Every tenant can hold several vaults. Storage, index and vector keys carry a vault id,
every vault-scoped tool takes an optional `vault` argument that defaults to the tenant's
default vault, the web app has a vault switcher and vault-prefixed URLs, notes can carry
the client's modification time, and the owner's existing vault is moved onto the final
layout once with no re-embedding.

## Non-goals (and where they went)

- Zip import and export jobs: Spec B.
- Path-independent stable note ids (agent feedback item 4): **deferred to M8** (sync
  protocol), where an id mapping is needed anyway. `url` stays path-based; `move_note`
  returns the new `url`. *Owner to confirm.*
- Deleting or renaming a vault: not yet. Delete is destructive and arrives with the
  deletion job in M4; rename is cheap but waits for a web settings view. *Owner to
  confirm this is acceptable for the single-user period.*
- A `vault` claim in access tokens / per-vault connector scoping: M7 (scopes). Tokens stay
  tenant-wide, so one connector sees every vault of the tenant. *Assumption.*
- Replacing `lib/tenants.ts` with sign-up provisioning: M4.
- Per-vault vector indexes: not needed; one index per tenant with a filterable `vault`
  metadata key keeps the IAM ARN isolation unchanged.

## 1. Key layout

| Before | After |
|---|---|
| `tenants/<t>/vault/<path>` | `tenants/<t>/vaults/<v>/vault/<path>` |
| `tenants/<t>/index/<object>` | `tenants/<t>/vaults/<v>/index/<object>` |

- `src/core/paths.ts`: `tenantKey(tenantId, kind, path)` is replaced by
  `vaultKey(tenantId, vaultId, kind, path)`; nothing else concatenates a prefix.
- `VaultStore`, `IndexStore`, `VectorStore` constructors become
  `(tenantId, vaultId, clients?)`.
- Vector index name stays `t-<tenantId>`. Vector keys become `<vaultId>:<chunkId>` (the
  store adds and strips the prefix; sidecars keep bare chunk ids). Every vector carries
  metadata `vault: <vaultId>`; `query` always filters on it, combined with the existing
  optional `path` filter through `$and`.
- IAM: the data role's `tenants/${aws:PrincipalTag/TenantID}/*` conditions already cover
  every vault; no policy change. The S3 notification filter (`tenants/` + `.md`) is
  unchanged.
- Indexer key regex: `^tenants/([^/]+)/vaults/([^/]+)/vault/(.+\.md)$`. Old-layout keys
  no longer match and are ignored (this is how the migration's copy and the final
  cleanup produce no indexing work).
- `NoteChangedPayload` gains `vault: string` (the vault id). Webhook subscribers see it.

## 2. Vault registry (TenantsTable)

- Row `pk = TENANT#<t>`, `sk = VAULT#<vaultId>`: `{ vaultId, name, createdAt, updatedAt }`.
- `META` gains `defaultVaultId: string | null`.
- `TenantStoreLike` gains `listVaults(tenantId)`, `putVault(tenantId, record)` and
  `setDefaultVault(tenantId, vaultId)` (an `UpdateCommand` on META with
  `attribute_exists(pk)`, so it never creates a planless META row).
- `TenantRecord.defaultVaultId: string | null` (absent attribute → `null`).
- Vault ids are UUIDv4 from `crypto.randomUUID()`. Names are 1 to 64 characters after
  trimming and unique per tenant, compared case-insensitively.
- Limits: `Entitlements.maxVaults` (Free 1, Personal 5, Pro 25 already in `lib/plans.ts`).

## 3. Resolving the vault for a tool call

- Every vault-scoped tool (all current tools except `get_usage`, `list_clients` and the two
  new vault tools) accepts `vault?: string`: a vault id, or a vault name (case-insensitive).
- Resolution order: the argument when given; else the tenant's `defaultVaultId`; else, when
  the tenant has exactly one vault, that vault; else error `VAULT_NOT_FOUND` with message
  "no default vault; call list_vaults". An argument that matches nothing is also
  `VAULT_NOT_FOUND` (with `vault` echoed).
- The tenant's vault list is cached per tenant for 30 seconds in the MCP container (same
  pattern as `tenantCache`); `create_vault` invalidates it.
- `Deps` is restructured: `{ stores(vaultId): VaultStores; tenants; clients; embed; now? }`
  with `VaultStores = { vault: VaultStoreLike; index: IndexStoreLike; vectors: VectorStoreLike }`.
  `createDeps(tenantId)` memoizes one `VaultStores` per vault id. The vault cache
  (`getVaultView`, `getTasksView`) is keyed by `${tenantId}/${vaultId}`.
- `registerVaultTools` gets a `withVault(name, cb)` wrapper that runs `meter`, then
  `resolveVault`, then `cb(args, stores, vaultId)`; `withMeter` remains for the
  tenant-level tools.
- `AuthContext` does not change.

## 4. New and changed tools

- **`list_vaults()`** (read-only operation): `{ vaults: Array<{ id, name, createdAt, isDefault }>, defaultVaultId }`,
  sorted by name.
- **`create_vault(name, make_default?)`** (write operation): creates the row; when the
  tenant had no vaults or `make_default` is true, sets the default. Errors:
  `INVALID_ARGUMENT` (name length), `VAULT_EXISTS` (name taken), `QUOTA_EXCEEDED`
  (`maxVaults`, with `limit` and `used`).
- **`write_note`** gains `source_modified?: string` (ISO 8601, validated →
  `INVALID_ARGUMENT`), stored as object metadata `source-modified`. A write without it
  stores none: the note's source time is unknown after a server-side edit. *Assumption:
  this is the right semantics; `complete_task` and web edits therefore clear it.*
- **`read_note`** adds `modified` (S3 LastModified) and `sourceModified` (metadata or null).
- **`url`** fields everywhere become `https://<host>/app/v/<vaultId>/note/<path>[#heading]`
  (`noteUrl(host, vaultId, path, heading)`).
- `open_vault_viewer`, `move_note`, `delete_note`, `complete_task` and every read tool take
  `vault`; their success shapes are otherwise unchanged (additive only).
- New error codes `VAULT_NOT_FOUND`, `VAULT_EXISTS` in `docs/client-config.md`, the web
  client's `VaultErrorCode`, and `src/mcp/instructions.ts` gets one sentence on vaults.

## 5. Web app

- Router: every route accepts an optional leading `v/<vaultId>` segment
  (`/app/v/<id>/note/...`, `/app/v/<id>/tags`, `/app/v/<id>/`). `parseRoute` returns
  `{ route, vault: string | null }`; `routeToPath(route, vault)` prefixes when `vault` is
  set. The `Router` instance holds the current vault so views keep calling
  `navigate({ view, ... })` unchanged; `router.setVault(id | null)`.
- `VaultClient.setVault(id | null)` adds `vault` to every tool call; `listVaults()`,
  `createVault(name, makeDefault?)`.
- Shell header: a vault switcher button between the brand and the search field showing the
  current vault's name; its menu lists every vault (current marked, default badged) and a
  "New vault…" item that uses the existing dialogs module to ask for a name, creates it
  and navigates to `/app/v/<id>/`. Picking a vault navigates to that vault's home.
- Account page: a "Vaults" card (name, default badge, created date, count against
  `maxVaults`).
- Plain `/app/...` URLs (no `v/` prefix) keep working and mean the default vault; the
  switcher label then shows the default vault's name.

## 6. Owner migration (`scripts/migrate-layout.ts`, `npm run migrate-layout`)

```
npm run migrate-layout -- --tenant <id> [--name Main] [--vault <uuid>] [--cleanup]
```

1. Requires an existing META row (refuses otherwise; `npm run tenants -- set` first).
2. Creates the `VAULT#` row (name default `Main`, id given or generated) and sets
   `defaultVaultId` when unset. Re-runs reuse the default vault.
3. Copies every object under `tenants/<t>/vault/` and `tenants/<t>/index/` to the new
   prefixes with `CopyObject` (metadata preserved, so `source-modified` and sidecar etags
   stay valid: single-part copies keep their ETag). Skips a destination that already
   exists with the same ETag (idempotent), 16 in flight.
4. Rewrites vectors: `ListVectors` (`returnData`, `returnMetadata`) on `t-<t>`; every key
   without a `<vaultId>:` prefix is `PutVectors`-ed under the prefixed key with
   `vault` added to its metadata, then the old keys are deleted. No Bedrock call.
5. Prints counts. With `--cleanup`, verifies every source key has a destination and then
   deletes the old `vault/` and `index/` prefixes in batches of 1,000.

Sequence for the live cut-over (controller, recorded in `docs/deploy.md`): wait for the
Spec A backfill queue to drain; run the copy; deploy; verify live (`list_vaults`,
`read_note`, `search_text`, `semantic_search`, `list_tasks`, the web switcher); run
`--cleanup`. The copy's `ObjectCreated` events are ignored by the old indexer (regex) and
are no-ops for the new one (etag unchanged).

## 7. Other scripts

- `scripts/reindex.ts`: `--vault <id>` (default: the tenant's default vault from the table).
- `scripts/seed-vault.ts`: `--vault <id>` required.
- `scripts/tenants.ts show`: prints the vault rows.
- `scripts/e2e.ts`: `url` assertions expect the `/app/v/` form; adds `list_vaults` and
  `create_vault` + `QUOTA_EXCEEDED`-free happy path.
- the live browser walk: a step that opens the switcher and asserts the vault name.

## 8. Testing

- Unit: `vaultKey`; `noteUrl` ↔ router parity (both directions with the `v/` prefix);
  router parse/build with and without the prefix for every route; `VectorStore` key
  prefix/strip and `$and` filter; `TenantsStore` vault rows; indexer regex (old keys
  ignored); `resolveVault` (arg id, arg name, default, single-vault fallback, none);
  `list_vaults`/`create_vault` (limits, duplicate names, first vault becomes default);
  `write_note.source_modified` round-trip into metadata and `read_note.sourceModified`;
  `url` shape on `read_note`, `list_notes`, both searches.
- `scripts/migrate-layout.ts`: pure helpers (`newKey(oldKey, vaultId)`, vector key
  mapping) unit-tested; the S3/Vectors loops exercised with `aws-sdk-client-mock`.
- Playwright: switcher shows the seeded vault, creating a vault navigates to `/app/v/<id>/`,
  a `/app/v/<id>/note/...` deep link opens the note in that vault.
- Live (controller): the cut-over sequence above, recorded in the live verification record.

## Decisions recorded (owner to confirm later)

1. Vault is a tool argument, not a token claim (tokens stay tenant-wide until M7).
2. Default-vault URLs stay unprefixed in the web app; server-emitted `url`s are always
   prefixed.
3. A server-side write clears `sourceModified`.
4. Stable note ids deferred to M8; vault delete/rename deferred.
5. The migrated vault is named `Main`.
6. One vector index per tenant with a `vault` metadata filter (no new IAM surface).
