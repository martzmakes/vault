// Account & usage: who is signed in and on which plan, this month's metered
// usage (from get_usage), which clients hold a sign-in (list_clients), the
// tenant's vaults (with per-vault Export and an Import zip… button), and an
// Import/export Jobs card (see docs/specs/
// 2026-10-03-m3b-import-export-design.md section 6). Every card loads
// independently so one failure never blanks the others.
import { escapeHtml, formatBytes } from "../../shared/markdown.js";
import { AuthRequiredError, VaultToolError } from "../../shared/mcp-client.js";
import type { JobStatusResult, JobSummary, ListClientsResult, UsageResult, VaultSummary } from "../../shared/types.js";
import { describeJob, pollJob, uploadWithProgress } from "../jobs.js";
import { routeToPath } from "../router.js";
import { decodeAccessTokenSub } from "../shell.js";
import type { ViewDeps } from "./browse.js";
import { importDialog, type ImportTarget } from "./dialogs.js";
import { renderSignInPrompt } from "./signin.js";

/** How often a queued/running (or locally-started uploading) job is
 * re-polled via get_job_status until it settles — design spec section 6. */
const JOB_POLL_INTERVAL_MS = 3000;

export function relativeTime(iso: string, now: Date): string {
  const diff = Math.max(0, now.getTime() - new Date(iso).getTime());
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  return iso.slice(0, 10);
}

export function usageBar(used: number, limit: number | null): { percent: number; label: string } {
  if (limit === null) return { percent: 0, label: `${used} · not limited on this plan` };
  const percent = limit <= 0 ? 100 : Math.min(100, Math.round((used / limit) * 100));
  return { percent, label: `${used} of ${limit}` };
}

function barHtml(title: string, used: number, limit: number | null): string {
  const { percent, label } = usageBar(used, limit);
  return `
    <div class="usage-row" data-testid="usage-bar">
      <div class="usage-row-head"><span>${title}</span><span class="usage-label">${escapeHtml(label)}</span></div>
      <div class="usage-track"><div class="usage-fill" style="width:${percent}%"></div></div>
    </div>`;
}

/** Same bar, but the label is formatted in B/KB/MB/GB instead of a bare
 * count (attachments' attachmentStorage/egress usage fields). */
export function byteUsageBar(usedBytes: number, limitBytes: number): { percent: number; label: string } {
  // A 0 limit means "not on this plan" (Free is text only), not "used up":
  // usageBar's limit <= 0 branch would draw a full 100% bar reading "0 B of 0 B".
  if (limitBytes <= 0) return { percent: 0, label: "Not on this plan" };
  const { percent } = usageBar(usedBytes, limitBytes);
  return { percent, label: `${formatBytes(usedBytes)} of ${formatBytes(limitBytes)}` };
}

function byteBarHtml(title: string, usedBytes: number, limitBytes: number): string {
  const { percent, label } = byteUsageBar(usedBytes, limitBytes);
  return `
    <div class="usage-row" data-testid="usage-bar">
      <div class="usage-row-head"><span>${title}</span><span class="usage-label">${escapeHtml(label)}</span></div>
      <div class="usage-track"><div class="usage-fill" style="width:${percent}%"></div></div>
    </div>`;
}

function cardError(err: unknown, testid: string): string {
  const code = err instanceof VaultToolError ? `<span class="chip">${escapeHtml(err.code)}</span> ` : "";
  return `<p class="view-error" data-testid="${testid}">${code}${escapeHtml(err instanceof Error ? err.message : String(err))}</p>`;
}

function isSettledStatus(status: JobSummary["status"]): boolean {
  return status === "done" || status === "failed";
}

/** A done export's `downloadUrl`/`expiresAt` only come back from
 * get_job_status — list_jobs' rows never carry them (src/mcp/tools.ts). */
function jobRowHtml(job: JobSummary | JobStatusResult, vaultName: string, now: Date): string {
  const downloadUrl = "downloadUrl" in job ? job.downloadUrl : undefined;
  const showProgress = job.status === "uploading";
  const downloadHtml =
    job.type === "export" && job.status === "done" && downloadUrl
      ? `<a class="btn btn-secondary" data-testid="download-export" href="${escapeHtml(downloadUrl)}" target="_blank" rel="noopener">Download</a>`
      : "";
  return `
    <li class="job-row" data-job-id="${escapeHtml(job.jobId)}">
      <div class="job-row-head">
        <span class="job-type">${escapeHtml(job.type)}</span>
        <span class="vault-name">${escapeHtml(vaultName)}</span>
        <span class="badge" data-testid="job-status">${escapeHtml(job.status)}</span>
        <span class="job-meta">${escapeHtml(relativeTime(job.updatedAt, now))}</span>
      </div>
      <p class="job-counts">${escapeHtml(describeJob(job))}</p>
      ${
        showProgress
          ? `<div class="job-progress" data-testid="job-progress"><span class="job-progress-fill" style="width:0%"></span></div>`
          : ""
      }
      ${downloadHtml}
    </li>`;
}

export function renderAccountView(deps: ViewDeps): HTMLElement {
  const container = document.createElement("div");
  container.className = "account-view";
  const email = decodeAccessTokenSub(deps.session.getAccessToken()) ?? "signed in";
  container.innerHTML = `
    <h1 class="view-title">Account &amp; usage</h1>
    <section class="card account-card" data-testid="account-card">
      <h2>Account</h2>
      <dl class="account-dl">
        <dt>Signed in as</dt><dd data-testid="account-email">${escapeHtml(email)}</dd>
        <dt>Plan</dt><dd><span class="chip chip-accent" data-testid="plan-badge">…</span></dd>
      </dl>
      <button type="button" class="btn btn-secondary" data-testid="account-signout">Sign out</button>
    </section>
    <section class="card vaults-card" data-testid="vaults-card">
      <h2>Vaults</h2>
      <div class="vaults-list"><p class="search-status">Loading…</p></div>
      <div class="vaults-card-footer">
        <button type="button" class="btn btn-secondary" data-testid="import-zip">Import zip&hellip;</button>
        <input type="file" accept=".zip" data-testid="import-file" hidden />
      </div>
    </section>
    <section class="card jobs-card" data-testid="jobs-card">
      <h2>Import &amp; export</h2>
      <ul class="jobs-list"><li class="search-status">Loading…</li></ul>
    </section>
    <section class="card usage-card" data-testid="usage-card"><h2>Usage this month</h2><p class="search-status">Loading…</p></section>
    <section class="card clients-card" data-testid="clients-card"><h2>Connected clients</h2><p class="search-status">Loading…</p></section>`;

  container.querySelector<HTMLButtonElement>('[data-testid="account-signout"]')!.addEventListener("click", () => {
    deps.session.signOut();
    location.assign("/app/");
  });

  const vaultsCard = container.querySelector<HTMLElement>('[data-testid="vaults-card"]')!;
  const vaultsList = vaultsCard.querySelector<HTMLElement>(".vaults-list")!;
  const jobsCard = container.querySelector<HTMLElement>('[data-testid="jobs-card"]')!;
  const jobsList = jobsCard.querySelector<HTMLElement>(".jobs-list")!;
  const usageCard = container.querySelector<HTMLElement>('[data-testid="usage-card"]')!;
  const clientsCard = container.querySelector<HTMLElement>('[data-testid="clients-card"]')!;

  /** Vault names for the Jobs card's rows, filled in as the Vaults card
   * loads (and whenever the import dialog's "New vault…" path creates one),
   * so a job row never has to make its own list_vaults round trip. */
  const vaultNamesById = new Map<string, string>();
  /** Job ids whose "uploading" row was started from THIS page load — a
   * stray "uploading" row left behind by another tab/session is never
   * auto-polled (nothing here will ever commit it, so it would just poll
   * uselessly until pollJob's 600-call cap). */
  const localJobIds = new Set<string>();
  /** Job ids with a pollAndPatch loop already running, so a Jobs-card
   * refresh (after every import/export start) never stacks a second poller
   * on the same job (each poll is a metered get_job_status call). */
  const pollingJobIds = new Set<string>();
  /** Errors from this page's own import/export attempts. Kept here and
   * re-rendered above the rows by every refresh -- otherwise the refresh
   * that follows each attempt would wipe the error the moment it appeared. */
  const jobErrorsHtml: string[] = [];

  function vaultNameFor(vaultId: string): string {
    return vaultNamesById.get(vaultId) ?? vaultId;
  }

  function renderJobRows(jobs: JobSummary[]): void {
    const now = new Date();
    const errorsHtml = jobErrorsHtml.map((html) => `<li class="job-row">${html}</li>`).join("");
    jobsList.innerHTML =
      errorsHtml +
      (jobs.length === 0
        ? jobErrorsHtml.length === 0
          ? `<li class="search-empty">No import/export jobs yet.</li>`
          : ""
        : jobs.map((job) => jobRowHtml(job, vaultNameFor(job.vaultId), now)).join(""));
  }

  function patchJobRow(job: JobStatusResult): void {
    const row = jobsList.querySelector<HTMLLIElement>(`[data-job-id="${job.jobId}"]`);
    if (row) row.outerHTML = jobRowHtml(job, vaultNameFor(job.vaultId), new Date());
  }

  function renderJobError(err: unknown): void {
    const html = cardError(err, "job-error");
    jobErrorsHtml.unshift(html);
    jobErrorsHtml.splice(3); // the latest few are enough
    const li = document.createElement("li");
    li.className = "job-row";
    li.innerHTML = html;
    jobsList.querySelector(".search-empty")?.remove();
    jobsList.prepend(li);
  }

  function updateJobProgress(jobId: string, fraction: number): void {
    const fill = jobsList.querySelector<HTMLElement>(`[data-job-id="${jobId}"] .job-progress-fill`);
    if (fill) fill.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  }

  async function pollAndPatch(jobId: string, token: number): Promise<void> {
    if (pollingJobIds.has(jobId)) return;
    pollingJobIds.add(jobId);
    try {
      const settled = await pollJob(
        () => deps.client.getJobStatus(jobId),
        jobId,
        JOB_POLL_INTERVAL_MS,
        (job) =>
          deps.renderToken.current !== token ||
          isSettledStatus(job.status) ||
          // An upload this page gave up on will never be committed.
          (job.status === "uploading" && !localJobIds.has(jobId)),
      );
      if (deps.renderToken.current !== token) return;
      patchJobRow(settled);
      // import_commit only queues the job; its notes exist once it is done.
      if (settled.type === "import" && settled.status === "done") void deps.tree.loadRoot();
    } catch {
      // A failed poll just stops this loop; the next refreshJobs() restarts it.
    } finally {
      pollingJobIds.delete(jobId);
    }
  }

  /** A done export's row from list_jobs never carries `downloadUrl` (only
   * get_job_status adds it) — fetch it once and patch the row in place. */
  async function fetchDownloadLink(jobId: string, token: number): Promise<void> {
    try {
      const full = await deps.client.getJobStatus(jobId);
      if (deps.renderToken.current !== token) return;
      patchJobRow(full);
    } catch {
      // Leave the row without a Download link; the next refreshJobs() retries.
    }
  }

  async function refreshJobs(): Promise<void> {
    const token = deps.renderToken.current;
    try {
      const { jobs } = await deps.client.listJobs(10, { allVaults: true });
      if (deps.renderToken.current !== token) return;
      renderJobRows(jobs);
      for (const job of jobs) {
        if (job.type === "export" && job.status === "done") {
          void fetchDownloadLink(job.jobId, token);
        } else if (job.status === "queued" || job.status === "running" || (job.status === "uploading" && localJobIds.has(job.jobId))) {
          void pollAndPatch(job.jobId, token);
        }
      }
    } catch (err) {
      if (deps.renderToken.current !== token) return;
      if (err instanceof AuthRequiredError) return; // the usage card already swapped in the sign-in prompt
      jobsList.innerHTML = cardError(err, "jobs-error");
    }
  }

  /** Imports `file` into `target` (an existing vault, or a brand-new one
   * created first — a QUOTA_EXCEEDED creating that vault
   * must surface in the Jobs card and must never reach import_begin/start
   * an upload). import_begin/import_commit name the target vault per call
   * and never touch the client's selected vault, so switching vaults while
   * a long upload runs is never undone by the commit. */
  async function runImport(file: File, target: ImportTarget): Promise<void> {
    let targetVaultId: string;
    if (target.kind === "new") {
      try {
        const created = await deps.client.createVault(target.name);
        targetVaultId = created.id;
        vaultNamesById.set(created.id, created.name);
        deps.shell.setVaults([...(await deps.client.listVaults()).vaults], deps.client.getVault());
      } catch (err) {
        renderJobError(err);
        return; // never call import_begin when the vault couldn't be created
      }
    } else {
      targetVaultId = target.id;
    }

    try {
      const begin = await deps.client.importBegin(file.name, targetVaultId);

      localJobIds.add(begin.jobId);
      await refreshJobs();

      try {
        await uploadWithProgress({
          url: begin.uploadUrl,
          method: "PUT",
          contentType: "application/zip",
          file,
          onProgress: (fraction) => updateJobProgress(begin.jobId, fraction),
        });
      } catch (err) {
        localJobIds.delete(begin.jobId); // nothing will commit it now; stop polling it
        renderJobError(err);
        return;
      }

      await deps.client.importCommit(begin.jobId, targetVaultId);
      void deps.tree.loadRoot();
    } catch (err) {
      renderJobError(err);
    } finally {
      await refreshJobs();
    }
  }

  async function startImport(file: File): Promise<void> {
    let vaults: VaultSummary[];
    try {
      ({ vaults } = await deps.client.listVaults());
    } catch (err) {
      renderJobError(err);
      return;
    }
    const current = deps.client.getVault() ?? vaults.find((v) => v.isDefault)?.id ?? null;
    const result = await importDialog({ vaults, current });
    if (!result) return;
    await runImport(file, result.target);
  }

  async function startExport(vaultId: string): Promise<void> {
    try {
      await deps.client.exportBegin(vaultId);
    } catch (err) {
      renderJobError(err);
    } finally {
      await refreshJobs();
    }
  }

  const importButton = vaultsCard.querySelector<HTMLButtonElement>('[data-testid="import-zip"]')!;
  const importFile = vaultsCard.querySelector<HTMLInputElement>('[data-testid="import-file"]')!;
  importButton.addEventListener("click", () => importFile.click());
  importFile.addEventListener("change", () => {
    const file = importFile.files?.[0] ?? null;
    importFile.value = ""; // let the same file be picked again next time
    if (file) void startImport(file);
  });

  vaultsList.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-testid="export-vault"]');
    if (button?.dataset.vaultId) void startExport(button.dataset.vaultId);
  });

  void (async () => {
    try {
      // Needs both calls — the footer's "N of M" denominator (`maxVaults`)
      // comes from get_usage, not list_vaults — but still loads
      // independently of the usage/clients cards below, so a failure here
      // never blanks them (and vice versa).
      const [{ vaults }, usage]: [{ vaults: VaultSummary[] }, UsageResult] = await Promise.all([
        deps.client.listVaults(),
        deps.client.getUsage(),
      ]);
      for (const v of vaults) vaultNamesById.set(v.id, v.name);
      const now = new Date();
      vaultsList.innerHTML =
        vaults
          .map(
            (v) => `
          <div class="vault-row" data-testid="vault-row">
            <span class="vault-name">${escapeHtml(v.name)}</span>
            ${v.isDefault ? `<span class="badge">default</span>` : ""}
            <span class="vault-meta">created ${escapeHtml(relativeTime(v.createdAt, now))}</span>
            <button type="button" class="btn btn-ghost vault-row-export" data-testid="export-vault" data-vault-id="${escapeHtml(v.id)}">Export</button>
          </div>`,
          )
          .join("") + `<p class="account-note">${vaults.length} of ${usage.maxVaults} vaults.</p>`;
    } catch (err) {
      if (err instanceof AuthRequiredError) return; // the usage card already swapped in the sign-in prompt
      vaultsList.innerHTML = cardError(err, "vaults-error");
    }
  })();

  void refreshJobs();

  void (async () => {
    try {
      const u: UsageResult = await deps.client.getUsage();
      container.querySelector('[data-testid="plan-badge"]')!.textContent = `${u.plan}${u.unmetered ? " · unmetered" : ""}`;
      usageCard.innerHTML = `
        <h2>Usage this month</h2>
        ${barHtml("Agent operations", u.usage.agentOperations.used, u.usage.agentOperations.limit)}
        ${barHtml("Semantic searches", u.usage.semanticSearches.used, u.usage.semanticSearches.limit)}
        ${byteBarHtml("Attachment storage", u.usage.attachmentStorage.usedBytes, u.usage.attachmentStorage.limitBytes)}
        ${byteBarHtml("Downloads this month", u.usage.egress.usedBytes, u.usage.egress.limitBytes)}
        <p class="account-note">Rate limit ${u.rateLimits.operationsPerMinute} operations a minute per client. Resets ${escapeHtml(u.period.resetsAt.slice(0, 10))}.${u.firstParty ? " This web app's own calls are not counted." : ""}</p>`;
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        container.replaceChildren(renderSignInPrompt(deps.session, routeToPath({ view: "account" }, deps.router.getVault())));
        return;
      }
      usageCard.innerHTML = `<h2>Usage this month</h2>${cardError(err, "usage-error")}`;
    }
  })();

  void (async () => {
    try {
      const r: ListClientsResult = await deps.client.listClients();
      const now = new Date();
      clientsCard.innerHTML =
        `<h2>Connected clients</h2>` +
        (r.clients.length === 0
          ? `<p class="search-empty">No AI clients connected yet. <a href="/#connect">Connect one</a>.</p>`
          : r.clients
              .map(
                (c) => `
          <div class="client-row" data-testid="client-row">
            <div class="client-row-head">
              <span class="client-name">${escapeHtml(c.name)}</span>
              ${c.firstParty ? `<span class="chip chip-success">this app</span>` : ""}
              <span class="client-meta">${c.sessions} session${c.sessions === 1 ? "" : "s"} · last seen ${escapeHtml(relativeTime(c.lastSeen, now))}</span>
            </div>
            <div class="chip-row">${c.scope.split(" ").filter(Boolean).map((s) => `<span class="chip">${escapeHtml(s)}</span>`).join("")}</div>
          </div>`,
              )
              .join("")) +
        `<p class="account-note">Revoking a client arrives with scopes. Until then, sign out from the client itself.</p>`;
    } catch (err) {
      if (err instanceof AuthRequiredError) return; // the usage card already swapped in the sign-in prompt
      clientsCard.innerHTML = `<h2>Connected clients</h2>${cardError(err, "clients-error")}`;
    }
  })();

  return container;
}
