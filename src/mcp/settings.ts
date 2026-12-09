// OpenAI structured settings (`capabilities.extensions["openai/settings"]`,
// docs/adr/0012-live-viewer-and-openai-extensions.md): the schema, values and
// layout get_settings returns, and the validation update_settings applies.
// Pure functions over TenantSettings plus the tenant's vault list, so the
// tool registrations in tools.ts stay thin and the shapes are unit-testable.
import type { VaultRecord } from "../core/types.js";
import type { TenantSettings } from "./deps.js";

export const SETTINGS_READ_TOOL = "get_settings";
export const SETTINGS_UPDATE_TOOL = "update_settings";

export const DEFAULT_SETTINGS: TenantSettings = {
  viewerLiveUpdates: true,
  viewerRefreshSeconds: 5,
  viewerShareOpenNote: true,
};

export const REFRESH_SECONDS_MIN = 2;
export const REFRESH_SECONDS_MAX = 60;

export function withDefaults(stored: Partial<TenantSettings> | null): TenantSettings {
  return { ...DEFAULT_SETTINGS, ...(stored ?? {}) };
}

/** Wire names (what the host renders and sends back) ↔ TenantSettings fields. */
const WIRE_TO_FIELD = {
  live_updates: "viewerLiveUpdates",
  refresh_seconds: "viewerRefreshSeconds",
  share_open_note: "viewerShareOpenNote",
} as const satisfies Record<string, keyof TenantSettings>;

type WireKey = keyof typeof WIRE_TO_FIELD | "default_vault";

export interface SettingsReadResult {
  schema: { type: "object"; properties: Record<string, Record<string, unknown>>; required?: string[] };
  values: Record<string, string | number | boolean>;
  layout: Array<{
    kind: "group";
    title: string;
    items: Array<{ kind: "property"; property: string } | { kind: "tool"; tool: string; description?: string }>;
  }>;
}

export function settingsValues(settings: TenantSettings, vaults: VaultRecord[], defaultVaultId: string | null): Record<string, string | number | boolean> {
  const values: Record<string, string | number | boolean> = {
    live_updates: settings.viewerLiveUpdates,
    refresh_seconds: settings.viewerRefreshSeconds,
    share_open_note: settings.viewerShareOpenNote,
  };
  if (vaults.length > 0) {
    const current = vaults.find((v) => v.vaultId === defaultVaultId) ?? vaults[0]!;
    values.default_vault = current.name;
  }
  return values;
}

/** The full `SettingsReadResult`: every schema property has a value, groups appear in order. */
export function settingsReadResult(settings: TenantSettings, vaults: VaultRecord[], defaultVaultId: string | null): SettingsReadResult {
  const properties: Record<string, Record<string, unknown>> = {
    live_updates: {
      type: "boolean",
      title: "Live updates in the viewer",
      description: "When a note open in the vault viewer changes (an edit from chat, the web app or a sync), re-render it in place.",
    },
    refresh_seconds: {
      type: "integer",
      title: "Live update check interval (seconds)",
      description: "How often the viewer checks the open note for changes.",
      minimum: REFRESH_SECONDS_MIN,
      maximum: REFRESH_SECONDS_MAX,
    },
    share_open_note: {
      type: "boolean",
      title: "Share the open note with the chat",
      description: "The viewer tells the assistant which note is open (and its version), so \"edit this note\" targets it.",
    },
  };
  const layout: SettingsReadResult["layout"] = [
    {
      kind: "group",
      title: "Vault viewer",
      items: [
        { kind: "property", property: "live_updates" },
        { kind: "property", property: "refresh_seconds" },
        { kind: "property", property: "share_open_note" },
        { kind: "tool", tool: "open_vault_viewer", description: "Open the viewer on the default vault." },
      ],
    },
  ];
  if (vaults.length > 0) {
    properties.default_vault = {
      type: "string",
      title: "Default vault",
      description: "The vault tools use when a call names none.",
      enum: vaults.map((v) => v.name),
    };
    layout.push({
      kind: "group",
      title: "Vaults",
      items: [
        { kind: "property", property: "default_vault" },
        { kind: "tool", tool: "get_usage", description: "This month's agent operations and limits." },
      ],
    });
  }
  return { schema: { type: "object", properties }, values: settingsValues(settings, vaults, defaultVaultId), layout };
}

export interface ParsedSettingsUpdate {
  patch: Partial<TenantSettings>;
  /** The vault (by id) to make the default, when `default_vault` was set. */
  defaultVaultId?: string;
}

/** Validates `set` against the schema settingsReadResult advertises; returns an error message on the first bad key. */
export function parseSettingsUpdate(set: Record<string, unknown>, vaults: VaultRecord[]): ParsedSettingsUpdate | { error: string } {
  const patch: Partial<TenantSettings> = {};
  let defaultVaultId: string | undefined;
  for (const [key, value] of Object.entries(set)) {
    switch (key as WireKey) {
      case "live_updates":
      case "share_open_note":
        if (typeof value !== "boolean") return { error: `${key} must be a boolean` };
        patch[WIRE_TO_FIELD[key as "live_updates" | "share_open_note"]] = value;
        break;
      case "refresh_seconds":
        if (typeof value !== "number" || !Number.isInteger(value) || value < REFRESH_SECONDS_MIN || value > REFRESH_SECONDS_MAX) {
          return { error: `refresh_seconds must be an integer from ${REFRESH_SECONDS_MIN} to ${REFRESH_SECONDS_MAX}` };
        }
        patch.viewerRefreshSeconds = value;
        break;
      case "default_vault": {
        if (typeof value !== "string") return { error: "default_vault must be a vault name" };
        const vault = vaults.find((v) => v.name === value) ?? vaults.find((v) => v.vaultId === value);
        if (!vault) return { error: `no vault named ${value}` };
        defaultVaultId = vault.vaultId;
        break;
      }
      default:
        return { error: `unknown setting: ${key}` };
    }
  }
  return defaultVaultId ? { patch, defaultVaultId } : { patch };
}
