// The App Shell header's "● synced" status line (design/vault/README.md "App
// shell": "status '● synced 2m ago' (6px success dot, mono 12px)"). DOM-only
// from inside the class's own methods, never at module load time.
import type { IndexInfo } from "../shared/types.js";

export type StatusState = "synced" | "indexing" | "error";

export class StatusLine {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly el: HTMLElement) {
    this.synced();
  }

  /** "● synced" — the steady state once the vault view is known current. */
  synced(): void {
    this.clearTimer();
    this.setState("synced", "synced");
  }

  /**
   * "● {verb} · search and links update within about a minute" right after a
   * write/delete/move succeeds, reverting to synced() on its own after
   * `info.expectedWithinSeconds`.
   */
  indexing(info: IndexInfo, verb: "Saved" | "Deleted" | "Moved"): void {
    this.clearTimer();
    this.setState("indexing", `${verb} · search and links update within about a minute`);
    const delayMs = Math.max(0, info.expectedWithinSeconds) * 1000;
    this.timer = setTimeout(() => this.synced(), delayMs);
  }

  error(message: string): void {
    this.clearTimer();
    this.setState("error", message);
  }

  /** "● Uploading… NN%" while an attachment upload is in flight
   * — same visual state as `indexing`, just with a progress
   * fraction (0..1) instead of a fixed message. */
  uploading(fraction: number): void {
    this.clearTimer();
    this.setState("indexing", `Uploading… ${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`);
  }

  private setState(state: StatusState, text: string): void {
    this.el.dataset.state = state;
    this.el.textContent = `● ${text}`;
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
}
