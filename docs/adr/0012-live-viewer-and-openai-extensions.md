# ADR 0012: Live vault viewer and the rest of the OpenAI MCP extensions

Status: accepted. Date: 2026-11-06. Extends ADR 0010.

## Context

The owner keeps the vault viewer open in the host's side panel (the thread entrypoint, or the global sidebar entrypoint) while asking the main chat to edit notes. Before this change the viewer read a note once and never looked again, so an edit made from the chat (`write_note`) left the panel showing a stale note. The owner also asked to support as much of github.com/openai/mcp-extensions `docs/spec.md` as possible, including the sidebar (global) entrypoint.

Constraints that shape the design:

- The MCP endpoint is a stateless Lambda (ADR 0005). It cannot hold a session open to push `notifications/resources/updated` to a viewer. A tool result goes only to the widget instance that tool call created. A `write_note` from the main chat therefore never reaches the panel by itself.
- Cost discipline (`docs/cost-analysis.md`): UI chatter must not burn the monthly agent allowance. It also must not consume the per-minute rate limit that the model shares with the viewer it opened.

## Decision

### In-place updates (the main ask)

- **Vault notes: version checks while visible.** A new app-only tool, `get_note_version({ path, vault? })`, returns `{ path, exists, etag }` from one S3 HEAD. The viewer calls it every `refresh_seconds` (default 5 s, range 2–60 s) only while the page is visible, and once more immediately when it becomes visible again. When the etag changes, the viewer re-reads the note and re-renders it in place, keeping the scroll position and briefly highlighting the change. When the note is gone, it says so and clears the chat context.
- **Mid-edit safety.** If the viewer has unsaved edits when a change arrives, it shows a notice instead of reloading. Saving uses `if_match`. On `ETAG_CONFLICT` the user chooses: overwrite or reload.
- **Host files (the `.md` file entrypoint).** These follow the spec's own mechanism, since the host owns them:
  - `resources/read` requests `_meta["openai/resource"].representation: "text"`.
  - `resources/subscribe` delivers `notifications/resources/updated`, which triggers an in-place reload.
  - Edits save through `openai/resources/write` with `ifMatch`, and handle all three outcomes: `saved`, `conflict` and `too-large`.
- **Metering.** `get_note_version` and `search_mentions` are never metered and never count toward the shared per-minute limit. Instead, an in-container sliding window caps them at 120 calls per minute per tenant and client. This guards against a runaway page; it is not a quota.

### Telling the chat what is open (`ui/update-model-context`)

On every open or change, the viewer sends:

- A visible, titled text attachment (`openai/title`, `openai/group` "Vault viewer", `openai/thumbnail` set to the Vault mark as a data URI).
- An assistant-only block (`annotations.audience: ["assistant"]`) naming the vault, path and etag, with instructions to edit through `write_note` plus `if_match`.
- `structuredContent` carrying the same facts.

"Edit this note" therefore lands on the right note without overwriting a newer version. If the user removes the attachment (`hostContext["openai/modelContext"] === null`), the viewer does not re-attach that note until another one is opened. When nothing is open, it sends empty content.

### Other spec coverage

| Spec section | Support |
| --- | --- |
| Global (sidebar) entrypoint | `open_vault_viewer` declares `global`, accepts `{}`, is titled "Vault", and carries `icons` (`https://<host>/favicon.svg`); `serverInfo.icons` repeats it as the fallback. |
| Thread entrypoint | Declared; accepts `{}`. The live updates above are what make the side panel useful. |
| File entrypoint (`.md`) | Text representation, subscription, writes (above). The server ignores `_meta["openai/resource"].path`; it has no filesystem. |
| Deep links | `hostContext["openai/deepLink"]` `?path=` opens a note at init, and `host-context-changed` now navigates in place. |
| Display modes | Unchanged: `inline` and `fullscreen`, with `fullscreen` preferred. |
| Structured settings | `openai/settings` → `get_settings` / `update_settings`, with these settings: `live_updates`, `refresh_seconds`, `share_open_note`, `default_vault`. Layout groups include the `open_vault_viewer` and `get_usage` tool items. Values are stored on a new `SETTINGS` row (partial; defaults fill the rest). The viewer reads them at startup. |
| Model context | Groups, titles, thumbnails, background blocks and removal handling (above). |
| `ui/message` | An "Ask" button drafts `[[path]]` as a titled item with `openai/message: { target: "active", send: false }`. It appears only when the host offers `message`. |
| Composer at-mentions | `openai/mentions` → `search_mentions({ query })`. It is app-only and read-only, and returns `ResourceLink`s `vault://<vaultId>/<path>` ranked by title, alias, then path; an empty query returns recent notes. A new `vault_note` resource template serves those URIs, metered as `read_note`. |
| Form elicitation | `delete_note` asks for confirmation through 2026-07-28 multi-round-trip `input_required`. It does this only when the request's client capabilities include both `elicitation.form` and `extensions["openai/elicitation"].form`, as the spec requires. The core `requestedSchema` is empty and the real form is in `_meta["openai/elicitation"].requestedSchema`. Nothing is metered or deleted until an accepted answer arrives. Every other client deletes immediately, as before. |
| WebMCP | When `document.modelContext` (or `navigator.modelContext`) exists, the viewer registers `get_open_note` and `open_note`. |
| Capabilities | `openai/ui`, `openai/settings` and `openai/mentions` appear under `extensions`, and are mirrored under `experimental` for 2025-11-25 `initialize`. The single source is `src/mcp/capabilities.ts`, which `discover-patch.ts` also enforces. |

### Not supported, and why

- **Opening local files (`openai/files/open`).** The vault lives in S3; there is no host filesystem path to hand over.
- **Plugin onboarding (`extensions["com.openai"].onboardingSkill`).** This is a plugin-manifest field, and this repo ships no ChatGPT plugin manifest. Add it alongside one if the app is published as a plugin.
- **Legacy `openai/elicitation/create` (2025-11-25).** It needs a server-to-client request mid-call, which the stateless JSON transport cannot make. Legacy clients keep the old unconfirmed delete.
- **Server push for vault notes.** This would need a long-lived connection or the events extension's webhooks, which go to a client's backend, not to a widget. The version checks above are the trade-off: about one HEAD request per open, visible viewer every few seconds.

## Consequences

- Five new tools (thirty-five total), one resource template, and one DynamoDB row type (`SETTINGS`). No infrastructure change.
- The viewer is tested headlessly against a host that advertises the OpenAI host capabilities (`test/app/viewer-live.e2e.test.ts`): live re-render after a chat write, attachment removal, Ask, delete and deep link, edit conflicts, and the file entrypoint's subscribe and write path. Hosts that support none of these still get the original read-only viewer, plus live updates and editing.
- The test host registers `ui/message` raw: ext-apps' AppBridge strips params-level `_meta`, where `openai/message` travels. Real hosts read the raw request.
