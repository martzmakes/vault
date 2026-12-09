// Signed-out state of /app/ — a gap the design doesn't cover (README "Gaps"),
// adapted from screen a (Vault Sign-in.dc.html) of the OAuth sign-in flow:
// same card chrome and copy, but a single "Continue with email" button that
// kicks off this app's own PKCE flow (`session.beginSignIn`) instead of an
// email-entry form — the email form itself lives on the OAuth server's own
// page a (src/oauth/handler.ts).
import { vaultMarkSvg } from "../../shared/mark.js";
import type { Session } from "../auth/session.js";

/** The deployment's CONTACT_EMAIL, which scripts/build-web.ts writes into
 * app/web/index.html as `<meta name="vault-contact-email">` when it is set. */
function contactEmail(): string | null {
  const content = document.querySelector<HTMLMetaElement>('meta[name="vault-contact-email"]')?.content.trim();
  return content ? content : null;
}

export function renderSignInPrompt(session: Session, returnTo: string): HTMLElement {
  const contact = contactEmail();
  const requestAccess = contact ? ` <a class="screen-link" data-testid="request-access">Request access</a>` : "";
  const el = document.createElement("div");
  el.className = "screen signin-screen";
  el.dataset.testid = "signin-prompt";
  el.innerHTML = `
    <div class="screen-topbar">${vaultMarkSvg(22)}<span class="screen-wordmark">vault</span></div>
    <main class="screen-main">
      <div class="screen-col">
        <div>
          <h2>Sign in to Vault</h2>
          <p class="screen-sub">We'll email you a one-time link. No password.</p>
        </div>
        <button type="button" class="btn btn-primary" data-testid="signin-button">Continue with email</button>
        <p class="screen-hint">Vault is private while in beta.${requestAccess}</p>
      </div>
    </main>
  `;

  // Set as a property, not interpolated, so the address is never parsed as markup.
  const link = el.querySelector<HTMLAnchorElement>('[data-testid="request-access"]');
  if (link && contact) link.href = `mailto:${contact}`;

  const button = el.querySelector<HTMLButtonElement>('[data-testid="signin-button"]');
  button?.addEventListener("click", () => {
    void session.beginSignIn(returnTo);
  });

  return el;
}
