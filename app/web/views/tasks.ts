// Tasks view: open/done/all checkboxes across the vault (optionally one
// folder), grouped by note then heading, completed in place through
// complete_task. Rows never move after a toggle (the list is re-sorted only
// on the next load), and an index-lag mismatch is a per-row message.
import { escapeHtml } from "../../shared/markdown.js";
import { AuthRequiredError, VaultToolError } from "../../shared/mcp-client.js";
import type { ListTasksResult } from "../../shared/types.js";
import { routeToPath } from "../router.js";
import type { ViewDeps } from "./browse.js";
import { renderSignInPrompt } from "./signin.js";

type Task = ListTasksResult["tasks"][number];
export type TaskStatus = "open" | "done" | "all";

export function groupTasksByNote(tasks: Task[]): Array<{ path: string; groups: Array<{ heading: string | null; tasks: Task[] }> }> {
  const out: Array<{ path: string; groups: Array<{ heading: string | null; tasks: Task[] }> }> = [];
  for (const t of tasks) {
    let note = out[out.length - 1];
    if (!note || note.path !== t.path) {
      note = { path: t.path, groups: [] };
      out.push(note);
    }
    let group = note.groups[note.groups.length - 1];
    if (!group || group.heading !== t.heading) {
      group = { heading: t.heading, tasks: [] };
      note.groups.push(group);
    }
    group.tasks.push(t);
  }
  return out;
}

function titleFromPath(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.replace(/\.md$/i, "");
}

function rowHtml(t: Task): string {
  return `
    <label class="task-row${t.done ? " task-done" : ""}" data-testid="task-row" data-path="${escapeHtml(t.path)}" data-line="${t.line}">
      <input type="checkbox" ${t.done ? "checked" : ""} aria-label="${escapeHtml(t.text)}" />
      <span class="task-text">${escapeHtml(t.text)}</span>
    </label>`;
}

function controlsHtml(status: TaskStatus, folder: string): string {
  const chip = (s: TaskStatus, label: string) =>
    `<button type="button" class="chip${s === status ? " active" : ""}" data-testid="status-${s}" data-status="${s}" aria-pressed="${s === status}">${label}</button>`;
  return `
    <div class="tasks-controls">
      <div class="chip-row" role="group" aria-label="Status">${chip("open", "Open")}${chip("done", "Done")}${chip("all", "All")}</div>
      <input type="text" class="input tasks-folder" data-testid="tasks-folder" placeholder="Folder (optional)" value="${escapeHtml(folder)}" />
    </div>`;
}

export function renderTasksView(deps: ViewDeps, status: TaskStatus, folder: string): HTMLElement {
  const container = document.createElement("div");
  container.className = "tasks-view";
  container.innerHTML = `<h1 class="view-title">Tasks</h1>${controlsHtml(status, folder)}<div class="tasks-list" data-testid="tasks-list"><p class="search-status">Loading…</p></div>`;
  const list = container.querySelector<HTMLElement>('[data-testid="tasks-list"]')!;
  let cursor: string | null = null;
  let loaded = 0;

  container.querySelectorAll<HTMLButtonElement>("[data-status]").forEach((b) =>
    b.addEventListener("click", () => deps.router.navigate({ view: "tasks", status: b.dataset.status as TaskStatus, folder })),
  );
  container.querySelector<HTMLInputElement>('[data-testid="tasks-folder"]')!.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    const value = (event.target as HTMLInputElement).value.trim().replace(/^\/+|\/+$/g, "");
    deps.router.navigate({ view: "tasks", status, folder: value });
  });

  const renderPage = (result: ListTasksResult): void => {
    container.querySelector(".load-more")?.remove();
    if (loaded === 0) list.innerHTML = "";
    const html = groupTasksByNote(result.tasks)
      .map(
        (note) => `
        <section class="card task-note" data-path="${escapeHtml(note.path)}">
          <h2 class="task-note-title"><button type="button" class="task-note-link" data-path="${escapeHtml(note.path)}">${escapeHtml(titleFromPath(note.path))}</button> <span class="result-row-heading">${escapeHtml(note.path)}</span></h2>
          ${note.groups.map((g) => `${g.heading ? `<h3 class="task-heading">${escapeHtml(g.heading)}</h3>` : ""}${g.tasks.map(rowHtml).join("")}`).join("")}
        </section>`,
      )
      .join("");
    list.insertAdjacentHTML("beforeend", html);
    loaded += result.tasks.length;
    container.querySelector(".view-title")!.innerHTML = `Tasks <span class="rail-count">${result.total}</span>`;
    if (loaded === 0) {
      const empty = status === "open" ? "Nothing open." : status === "done" ? "Nothing done yet." : "No tasks.";
      list.innerHTML = `<p class="search-empty" data-testid="tasks-empty">${empty}</p>`;
    }
    cursor = result.nextCursor;
    if (cursor) {
      container.insertAdjacentHTML("beforeend", `<button type="button" class="btn btn-secondary load-more" data-testid="load-more">Load more</button>`);
      container.querySelector<HTMLButtonElement>(".load-more")!.addEventListener("click", () => void loadPage());
    }
  };

  const loadPage = async (): Promise<void> => {
    try {
      renderPage(await deps.client.listTasks({ status, ...(folder ? { folder } : {}), limit: 50, ...(cursor ? { cursor } : {}) }));
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        container.replaceChildren(renderSignInPrompt(deps.session, routeToPath({ view: "tasks", status, folder }, deps.router.getVault())));
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const title = err instanceof VaultToolError && err.code === "INDEX_UNAVAILABLE" ? "Not ready yet" : "Couldn't load tasks";
      list.innerHTML = `<div class="card view-error"><h2>${title}</h2><p>${escapeHtml(message)}</p></div>`;
    }
  };

  list.addEventListener("click", (event) => {
    const link = (event.target as HTMLElement).closest<HTMLElement>(".task-note-link");
    if (link) deps.router.navigate({ view: "note", path: link.dataset.path ?? "" });
  });

  list.addEventListener("change", (event) => {
    const box = event.target as HTMLInputElement;
    if (box.type !== "checkbox") return;
    const row = box.closest<HTMLElement>(".task-row");
    if (!row) return;
    const path = row.dataset.path ?? "";
    const line = Number(row.dataset.line);
    const text = row.querySelector(".task-text")?.textContent ?? "";
    const done = box.checked;
    box.disabled = true;
    if (row.nextElementSibling?.classList.contains("task-row-error")) row.nextElementSibling.remove();
    void (async () => {
      try {
        const result = await deps.client.completeTask({ path, line, done, expect_text: text });
        row.classList.toggle("task-done", result.done);
        deps.status.indexing(result.index, "Saved");
      } catch (err) {
        box.checked = !done;
        const message =
          err instanceof VaultToolError && (err.code === "TASK_MISMATCH" || err.code === "ETAG_CONFLICT")
            ? "This item changed since the list loaded."
            : err instanceof Error
              ? err.message
              : String(err);
        // Beside the label, not inside it: tapping the message must not toggle the checkbox again.
        row.insertAdjacentHTML(
          "afterend",
          `<span class="task-row-error" data-testid="task-row-error">${escapeHtml(message)} <a href="${routeToPath({ view: "tasks", status, folder }, deps.router.getVault())}">Reload</a></span>`,
        );
      } finally {
        box.disabled = false;
      }
    })();
  });

  void loadPage();
  return container;
}
