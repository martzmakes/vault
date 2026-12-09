# ADR 0010: OpenAI plugin extensions and MCP events

Status: accepted for the POC. Date: 2026-09-30.

## Context

The owner asked for the POC to support the ChatGPT plugin surfaces described at developers.openai.com/plugins/build/extensions and the MCP events contract at developers.openai.com/plugins/build/mcp-events.

## Findings

Extensions (from github.com/openai/mcp-extensions `docs/spec.md`):

- Advertised in server capabilities under `extensions` (2026-07-28) with identifiers such as `openai/ui`, `openai/settings`, `openai/files`.
- A tool binds a UI by `_meta.ui.resourceUri` pointing at a `ui://` resource with `mimeType: "text/html;profile=mcp-app"`, plus `_meta["openai/ui"].entrypoints`, each `{ type: "global" | "thread" | "file", extensions?: [".md"] }`.
- Display modes are declared on the resource: `_meta["openai/ui"].availableDisplayModes` and `preferredDisplayMode`, values `inline` or `fullscreen`.
- A file entrypoint's tool receives `{ file: { name, resourceUri } }`; the app reads and writes the host file through `openai/resources/read` and `openai/resources/write`.
- The reference helper `@openai/mcp-extensions` depends on the v1 SDK. This project uses the v2 SDK (`@modelcontextprotocol/server` 2.2.0, the only published SDK implementing 2026-07-28), so the metadata is written directly and the app runtime comes from `@modelcontextprotocol/ext-apps` 2.x, which peers with v2.

Events (from the OpenAI page; the underlying MCP draft is an experimental extension):

- Requires protocol version 2026-07-28. Declared as `capabilities.events: {}` in `server/discover`.
- Methods `events/list`, `events/subscribe`, `events/unsubscribe` on the authenticated MCP endpoint.
- Webhook delivery only. Subscribe carries `delivery: { mode: "webhook", url, secret: "whsec_<base64>" }`; the server verifies the callback with a signed `{ type: "verification", challenge }` POST that must be echoed with a 2xx.
- Deliveries are Standard Webhooks signed (`webhook-id`, `webhook-timestamp`, `webhook-signature`, plus `X-MCP-Subscription-Id`), one event per request, body at most 256 KiB, no retries on 410 or 413, callbacks must be public HTTPS with no redirects followed.
- Subscriptions carry `refreshBefore`; the client re-subscribes with its cursor before then.

## Decision

1. **Vault viewer MCP App.** One `ui://obsidian-vault/viewer` resource, an HTML page bundled from `app/viewer` with `@modelcontextprotocol/ext-apps`. It shows a folder listing and renders a note with wikilinks that open the linked note through `read_note`. Bound to a new tool `open_vault_viewer(path?)` with entrypoints `global`, `thread` and `file` (`.md`). The file entrypoint renders the host-provided file read-only in the POC. Display modes `inline` and `fullscreen`, preferred `fullscreen`. The tool result is text plus `structuredContent` only: the earlier `resource_link` content block was removed because hosts reject it ("Resource links are not currently supported"); rendering is driven by the tool's `_meta.ui.resourceUri` metadata (registered via `registerAppTool`/`registerAppResource`).
2. **Capabilities.** `extensions: { "openai/ui": {} }` and `events: {}` are added to the `server/discover` result. If the SDK's schema strips unknown capability keys, the Lambda patches the JSON of the discover response after the SDK produces it.
3. **One event, `note.changed`.** Arguments `path_prefix?` and `tag?`. Payload `{ path, kind: "created" | "updated" | "deleted", title?, tags?, summary? }`, with the summary capped so the body stays far below 256 KiB. Published by the indexer after it has processed a note, so subscribers see a note only once its index entry is current.
4. **Subscriptions in DynamoDB**, keyed by tenant. Verification happens synchronously inside `events/subscribe`. Delivery is attempted from the indexer with two retries and exponential backoff; failures are logged, not queued. `refreshBefore` is seven days. `events/unsubscribe` is idempotent and scoped to the caller's tenant.
5. **Routing.** The Lambda routes `events/*` methods itself, after token verification and before the SDK handler, because the SDK has no events extension.
6. **Signing.** The `standardwebhooks` package signs deliveries and the verification request.

## Host metadata

Claude and ChatGPT read different subsets of `_meta`, split across the tool and the resource (`src/mcp/widget-meta.ts` is the single source of truth, shared by the registrations in `src/mcp/tools.ts`/`src/mcp/server.ts` and by the tests):

- **Claude** reads `_meta.ui.resourceUri` off the `open_vault_viewer` tool (plus the legacy flat `ui/resourceUri` key `registerAppTool` mirrors it into), and `_meta.ui.domain`/`csp`/`permissions` off the `ui://obsidian-vault/viewer` resource. `ui.domain` must be the bare (no-scheme) hashed sandbox hostname `sha256(mcpUrl).hex.slice(0, 32) + ".claudemcpcontent.com"`, not the verified public HTTPS URL — **a wrong `ui.domain` makes Claude silently decline to render** (no error surfaces to the model; it just never issues `resources/read`).
- **ChatGPT** reads `openai/outputTemplate` and `openai/widgetAccessible` off the tool, and `openai/widgetCSP` (snake_case keys) plus `openai/widgetPrefersBorder` off the resource. It ignores the `ui.*` block entirely.

The tool's `_meta.ui` carries only `resourceUri` — CSP/permissions/domain on the tool are ignored (with a warning, on Claude) and belong on the resource instead.

## Consequences

- The viewer app cannot be verified inside ChatGPT until the owner connects it there; it is exercised with a headless check that the resource is served and that the tool carries the metadata.
- Event delivery adds outbound HTTP from the indexer to owner-supplied URLs, so the same SSRF guard used for client ID metadata documents applies.
- Delivery was verified live on 2026-10-01 with a throwaway receiver stack (`lib/events-probe-stack.ts`, `scripts/e2e-events.ts`, the live verification record). That run found deliveries missing `X-MCP-Subscription-Id` (only the verification handshake carried it), fixed in `deliver()` the same day.
- The v1-only helper package is not used, which means no upstream validation of the metadata shapes; the shapes are taken from the specification document and pinned in tests.
