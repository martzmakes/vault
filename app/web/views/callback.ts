// /app/callback — exchanges the authorization code for tokens and bounces
// back to wherever sign-in started. Adapted from screen c (magic-link
// landing) of Vault Sign-in.dc.html; the failure state borrows screen f2's
// (invalid-request) chrome since the design has no screen for "the code
// exchange itself failed" (README "Gaps": "The web app's own /app/callback
// page while the code is exchanged (screen c fits)").
import { escapeHtml } from "../../shared/markdown.js";
import { vaultMarkSvg } from "../../shared/mark.js";
import { parseRoute } from "../router.js";
import type { Router } from "../router.js";
import type { Session } from "../auth/session.js";

export interface CallbackDeps {
  session: Session;
  router: Router;
}

function stepsHtml(): string {
  const check =
    '<svg viewBox="0 0 24 24" width="16" height="16" class="step-check" aria-hidden="true"><path d="M20 6 9 17l-5-5"></path></svg>';
  return `
    <ol class="callback-steps">
      <li class="done">${check}Link verified</li>
      <li class="done">${check}Session created</li>
      <li class="active"><span class="step-dot" aria-hidden="true"></span>Redirecting</li>
    </ol>
  `;
}

function renderLoading(el: HTMLElement): void {
  el.innerHTML = `
    <div class="screen-topbar">${vaultMarkSvg(22)}<span class="screen-wordmark">vault</span></div>
    <main class="screen-main">
      <div class="screen-col">
        <div>
          <h2>Signing you in</h2>
          <p class="screen-sub">Finishing sign-in and taking you back to your vault.</p>
        </div>
        ${stepsHtml()}
      </div>
    </main>
  `;
}

function renderError(el: HTMLElement, message: string): void {
  el.innerHTML = `
    <div class="screen-topbar">${vaultMarkSvg(22)}<span class="screen-wordmark">vault</span></div>
    <main class="screen-main">
      <div class="screen-col">
        <span class="icon-tile danger" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"></path><path d="M12 9v4"></path><path d="M12 17h.01"></path></svg>
        </span>
        <div>
          <h2>Sign-in failed</h2>
          <p class="screen-sub">${escapeHtml(message)}</p>
        </div>
        <a class="btn btn-secondary" href="/">Back to Vault</a>
      </div>
    </main>
  `;
}

async function run(deps: CallbackDeps, el: HTMLElement): Promise<void> {
  try {
    const { returnTo } = await deps.session.completeSignIn(location.href);
    const { route, vault } = parseRoute(new URL(returnTo, location.origin));
    deps.router.setVault(vault);
    deps.router.navigate(route, { replace: true });
  } catch (err) {
    renderError(el, err instanceof Error ? err.message : String(err));
  }
}

export function renderCallbackView(deps: CallbackDeps): HTMLElement {
  const el = document.createElement("div");
  el.className = "screen callback-screen";
  el.dataset.testid = "callback-status";
  renderLoading(el);
  void run(deps, el);
  return el;
}
