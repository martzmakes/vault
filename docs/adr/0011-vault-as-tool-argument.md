# ADR 0011: Vault is a tool argument, not a token claim

Status: accepted. Date: 2026-10-02.

## Context

A tenant can now hold more than one vault (`docs/specs/2026-10-02-m3a-vault-layout-design.md`). Every vault-scoped tool call now needs to know which vault to run against, and every client of the server (the web app, Claude, ChatGPT, Claude Code, Muse and the rest in `docs/client-config.md`) needs a way to address a specific one.

Two places could carry that identifier: the OAuth access token, as a `vault` claim minted when the client authorizes, or each tool call's input, as an optional argument resolved per call. Tokens are already tenant-wide today (one `tenant_id` claim, no per-vault or per-resource scoping); adding a `vault` claim would mean minting a separate token per vault, which this server's OAuth flow does not support yet, and which would multiply the number of tokens a client holds for no benefit until there is an actual reason to restrict a client to one vault.

Reconnecting a client has a real cost here. Approval is an emailed magic link to an allow-listed address (`docs/client-config.md`), and every already-configured client (Claude, ChatGPT, Claude Code, Muse, etc.) would need to redo that flow if the shape of the token changed. Per-client scoping, including a possible per-vault scope, is planned separately; multiple vaults should not force a reconnect.

## Decision

The vault is a tool argument (`vault?: string`): a vault id, or a vault name matched case-insensitively, read from `list_vaults`. It is resolved once per call, not stored on the token: the argument when given, else the tenant's `defaultVaultId`, else the tenant's one vault when it has exactly one, else `VAULT_NOT_FOUND` naming `list_vaults`. `AuthContext` is unchanged by this: it still carries only `tenantId`, `subject`, `scopes` and `clientId`. Every vault-scoped tool takes the argument the same way; `list_vaults`, `create_vault`, `list_clients` and `get_usage` are tenant-level and do not. The web app resolves its own vault from the `/app/v/<vaultId>/...` URL prefix and passes it on every call like any other client would.

## Consequences

- One connected client, with one access token, reaches every vault on its tenant. There is no way today to mint a client that can only reach one vault; that is acceptable for the single-user period multiple vaults ship into.
- Server-emitted `url`s must always carry the vault id (`https://<host>/app/v/<vaultId>/note/<path>[#heading]`), since a URL on its own would otherwise be ambiguous about which vault it opens, unlike a tool call, which carries an argument to resolve against. The web app's own address for a tenant's default vault is the one exception and stays unprefixed.
- No client needs to reconnect or re-authorize for the vault layout itself: existing tokens keep working unchanged, pointed at whichever vault a call's argument (or the tenant's default) resolves to. Clients do still need to reconnect to discover the two new tools, `list_vaults` and `create_vault`, since an MCP client's tool list is cached at connect time.
- If per-client scopes are added, a `vault` scope becomes possible without a breaking change: it would narrow which vault ids `resolveVault` accepts for that client's token, layered on top of the same argument-based resolution rather than replacing it.
